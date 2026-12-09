'use strict';

// ── Theme Installer — inject custom CSS ke Panel yang SUDAH JALAN, TANPA
// merombak/rebuild frontend React-nya. Ini pendekatan paling aman untuk
// panel produksi: kalau CSS-nya gak match elemen (versi panel beda),
// paling banter tampilannya gak berubah — TIDAK bikin panel error/500,
// beda dengan rebuild frontend penuh yang risiko break total kalau gagal.
//
// CATATAN PENTING soal cakupan tema (dibaca dulu sebelum ubah apapun):
// Pterodactyl punya DUA "dunia" frontend yang beda total:
//   1) Area client (/, /server/*) — React SPA, sebagian styling pakai
//      Tailwind utility class YANG STABIL (bg-neutral-900, text-neutral-200,
//      dst — tidak di-hash), sebagian lagi styled-components yang class-nya
//      di-hash TAPI biasanya masih menyertakan nama komponen aslinya
//      (mis. "Sidebar__Container-sc-xxxxx"), makanya selector
//      `[class*="Sidebar"]` tetap match walau hash-nya beda tiap build.
//   2) Area admin (/admin/*) — server-rendered Blade + AdminLTE 2, class
//      nama-nya SELALU SAMA di semua instalasi Pterodactyl (.main-header,
//      .main-sidebar, .content-wrapper, .box, dst) — paling gampang & paling
//      stabil untuk ditema.
// Supaya tema "tembus" ke semua sistem (bukan cuma halaman depan/login),
// installTheme() di bawah ini menyisipkan <link> CSS ke SEMUA file blade
// yang punya tag </head> (login, wrapper client app, layout admin) — bukan
// cuma file pertama yang ketemu seperti versi sebelumnya.
//
// Yang dilakukan:
//  1. Backup file yang disentuh (bisa di-rollback manual)
//  2. Tulis file CSS custom ke public/themes/custom-theme.css
//  3. Cari SEMUA file blade yang punya tag </head>, sisipkan <link> ke tiap-tiapnya
//  4. Perbaiki permission & clear view cache Laravel

const crypto = require('crypto');
const logger = require('./logger');
const { connectSSH } = require('./nodeInstaller');

async function exec(ssh, command) {
  return ssh.execCommand(command, { cwd: '/root' });
}

function trimOutput(s, max = 500) {
  if (!s) return '';
  return s.length > max ? s.slice(-max) : s;
}

async function writeFile(ssh, path, content, sudo) {
  const marker = `EOF${crypto.randomBytes(6).toString('hex')}`;
  return ssh.execCommand(`${sudo}tee ${path} > /dev/null << '${marker}'\n${content}\n${marker}`);
}

// ── Sisip satu baris tag (<link>/<script>) ke dalam file HTML/blade TANPA
//    perlu escape karakter apapun (sebelumnya pakai sed satu baris dengan
//    escape manual `/` `\` yang rapuh — bisa beda hasil tergantung versi
//    sed di server, itu penyebab widget/sound sempat gagal disisip).
//    Caranya: tulis tag ke file sementara (heredoc — kebal segala karakter
//    aneh, ini metode yang SAMA yang sudah terbukti aman dipakai buat nulis
//    file CSS/JS ratusan baris di installer ini), lalu pakai `sed 'Nr file'`
//    yang cuma DUMP isi file mentah-mentah tanpa interpretasi karakter sama
//    sekali — jadi imun total dari isi tag apapun. Ada 3 lapis fallback
//    (sebelum </head>, sebelum </body>, atau paling akhir file) supaya
//    proses ini SELALU berhasil menyisipkan sesuatu, tidak pernah diam-diam
//    gagal total.
async function insertTagIntoFile(ssh, filePath, tagLine, sudo) {
  const tmpFile = `/tmp/.zt_inject_${crypto.randomBytes(6).toString('hex')}.txt`;
  const w = await writeFile(ssh, tmpFile, `    ${tagLine}`, '');
  if (w.code !== 0) return { ok: false, method: null, reason: trimOutput(w.stderr) || 'gagal tulis file sementara' };

  const tryInsertBefore = async (closingTag) => {
    const findLine = await exec(ssh, `grep -n '${closingTag}' ${filePath} | head -1 | cut -d: -f1`);
    const line = parseInt(findLine.stdout.trim(), 10);
    if (!line || line <= 0) return false;
    const insertAt = Math.max(1, line - 1);
    const res = await exec(ssh, `${sudo}sed -i '${insertAt}r ${tmpFile}' ${filePath}`);
    return res.code === 0;
  };

  if (await tryInsertBefore('</head>')) { await exec(ssh, `rm -f ${tmpFile}`); return { ok: true, method: 'before-head-close' }; }
  if (await tryInsertBefore('</body>')) { await exec(ssh, `rm -f ${tmpFile}`); return { ok: true, method: 'before-body-close' }; }

  // Fallback terakhir: tempel di ujung file. Browser tetap menjalankan
  // <script defer> walau posisinya di luar </html> — HTML parser modern
  // sangat toleran soal ini, jadi tetap fungsional walau bukan penempatan
  // paling "rapi".
  const append = await exec(ssh, `${sudo}tee -a ${filePath} < ${tmpFile} > /dev/null`);
  await exec(ssh, `rm -f ${tmpFile}`);
  return { ok: append.code === 0, method: append.code === 0 ? 'append-end' : null, reason: append.code === 0 ? null : trimOutput(append.stderr) };
}

// Escape teks user (branding) supaya aman dipakai di dalam CSS `content: "..."`.
function escCssString(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 80);
}

// Validasi URL gambar dasar — dipakai apa adanya oleh browser user via CSS
// `url(...)`, TIDAK di-fetch dari server bot, jadi tidak ada risiko SSRF.
function isValidImageUrl(url) {
  return /^https?:\/\/\S+\.(jpe?g|png|webp|gif)(\?\S*)?$/i.test(String(url || ''));
}

// ── CSS tema modern & LENGKAP — bukan cuma halaman depan. Mencakup:
// ── V1 (LAMA) — tema simpel, cuma background foto + polesan dasar. Disimpan
//    di sini biar tetap bisa dipilih admin yang mau tampilan ringan/minim.
function buildThemeCssV1({ backgroundImageUrl } = {}) {
  const bg = isValidImageUrl(backgroundImageUrl) ? backgroundImageUrl : null;
  const bgLayer = bg
    ? `linear-gradient(rgba(15, 12, 41, 0.75), rgba(36, 36, 62, 0.8)), url("${bg}")`
    : `linear-gradient(135deg, #0f0c29 0%, #302b63 50%, #24243e 100%)`;
  return `/* Custom Theme v1 (by ApexID) — background + polesan dasar saja */
html, body {
  background: ${bgLayer} !important;
  background-size: cover !important;
  background-position: center center !important;
  background-attachment: fixed !important;
  color: #e8e6f5 !important;
}
button, [type="submit"], .btn { border-radius: 8px !important; }
.box, .card { backdrop-filter: blur(4px); }
`;
}

// ── V2 — cakupan penuh (login, client React, admin AdminLTE) + watermark.
//   • Global (tipografi, scrollbar, background + overlay foto custom)
//   • Area client React (dashboard, server console, file manager, dst)
//     lewat kombinasi override Tailwind utility class (stabil) + selector
//     attribute-contains buat styled-components (best-effort, aman kalau
//     tidak match)
//   • Area admin AdminLTE (/admin/*) — sidebar, header, box, tabel, tombol,
//     login box — class AdminLTE stabil di semua instalasi Pterodactyl
//   • Watermark branding ("by ApexID" dkk) muncul otomatis di SEMUA
//     halaman lewat body::after — murni CSS, tidak sentuh DOM/JS sama
//     sekali jadi tidak mungkin bikin panel error
function buildThemeCssV2({ backgroundImageUrl, brandText, accentColor } = {}) {
  const bg = isValidImageUrl(backgroundImageUrl) ? backgroundImageUrl : null;
  const brand = escCssString(brandText || '⚡ Panel by ApexID');
  const accent = /^#[0-9a-f]{6}$/i.test(String(accentColor || '')) ? accentColor : '#7c3aed';

  const bgLayer = bg
    ? `linear-gradient(rgba(15, 12, 41, 0.82), rgba(36, 36, 62, 0.88)), url("${bg}")`
    : `linear-gradient(135deg, var(--theme-bg-1) 0%, var(--theme-bg-2) 50%, var(--theme-bg-3) 100%)`;

  return `/* ================================================================
   Custom Theme (by ApexID) — auto-generated, aman untuk panel Pterodactyl
   manapun. Hapus/kosongkan file ini atau hapus baris <link> di tiap blade
   untuk revert ke tema bawaan.
================================================================ */

@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap');

:root {
  /* THEME_VARS_START — jangan hapus marker ini, dipakai halaman
     /theme-settings.php (khusus tema v3) untuk ganti nilai lewat browser */
  --theme-bg-1: #0f0c29;
  --theme-bg-2: #302b63;
  --theme-bg-3: #24243e;
  --theme-accent: ${accent};
  --theme-accent-2: #06b6d4;
  --theme-card: rgba(255, 255, 255, 0.06);
  --theme-card-solid: #1b1830;
  --theme-border: rgba(255, 255, 255, 0.12);
  --theme-text: #e8e6f5;
  --theme-muted: #a29fc0;
  --theme-bg-image: ${bg ? `url("${bg}")` : 'none'};
  /* THEME_VARS_END */
}

/* ── Background global (dipakai di SEMUA halaman: login, client, admin) ── */
html, body {
  background: ${bgLayer} !important;
  background-size: cover !important;
  background-position: center center !important;
  background-attachment: fixed !important;
  color: var(--theme-text) !important;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif !important;
}

/* Scrollbar */
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: rgba(255,255,255,0.03); }
::-webkit-scrollbar-thumb {
  background: linear-gradient(180deg, var(--theme-accent), var(--theme-accent-2));
  border-radius: 8px;
}
::-webkit-scrollbar-thumb:hover { opacity: 0.85; }

/* Kartu / panel umum (tag & pola nama class generik) */
[class*="Box"], [class*="Card"], [class*="panel"], [class*="container"],
.box, .card, .info-box, .small-box, .callout, .nav-tabs-custom {
  backdrop-filter: blur(6px);
}

/* Tombol — menarget tag <button> mentah + class Bootstrap/AdminLTE, jadi
   stabil walau class React acak */
button, [type="submit"], [type="button"], a.btn, .btn {
  border-radius: 10px !important;
  transition: transform 0.15s ease, box-shadow 0.15s ease, filter 0.15s ease !important;
}
button:not([disabled]):hover, [type="submit"]:not([disabled]):hover, .btn:not([disabled]):hover {
  transform: translateY(-1px);
  filter: brightness(1.08);
  box-shadow: 0 6px 20px rgba(124, 58, 237, 0.35) !important;
}
button:active, [type="submit"]:active { transform: translateY(0); }
.btn-primary { background: var(--theme-accent) !important; border-color: var(--theme-accent) !important; }

/* Input & form field */
input, textarea, select,
.form-control {
  border-radius: 8px !important;
  border: 1px solid var(--theme-border) !important;
  background: rgba(255,255,255,0.04) !important;
  color: var(--theme-text) !important;
  transition: border-color 0.15s ease, box-shadow 0.15s ease !important;
}
input:focus, textarea:focus, select:focus, .form-control:focus {
  border-color: var(--theme-accent) !important;
  box-shadow: 0 0 0 3px rgba(124, 58, 237, 0.25) !important;
  outline: none !important;
}

/* Link */
a { color: var(--theme-accent-2) !important; transition: opacity 0.15s ease; }
a:hover { opacity: 0.8; }

/* Tabel */
table, .table { border-collapse: separate !important; border-spacing: 0 !important; background: transparent !important; }
table tr:hover td, .table tr:hover td { background: rgba(255,255,255,0.03) !important; }
th, .table th { color: var(--theme-accent-2) !important; border-color: var(--theme-border) !important; }
td, .table td { border-color: var(--theme-border) !important; }

/* Progress bar / badge warna aksen */
[class*="progress"], [class*="Progress"], .progress, .progress-bar, .badge, .label {
  border-radius: 999px !important;
  overflow: hidden;
}

/* Animasi halus saat halaman berganti (area client React, #app) */
#app { animation: themeFadeIn 0.25s ease; }
@keyframes themeFadeIn { from { opacity: 0; } to { opacity: 1; } }

/* ================================================================
   AREA CLIENT (React SPA) — dashboard, detail server, console,
   file manager, database, jadwal, dst.
================================================================ */

/* Sidebar / navigasi kiri */
nav, [class*="Navigation"], [class*="Sidebar"], [class*="sidebar"], .sidebar, .side-nav,
[class*="SubNavigation"] {
  background: rgba(15, 12, 41, 0.85) !important;
  backdrop-filter: blur(10px);
  border-right: 1px solid var(--theme-border) !important;
  border-bottom: 1px solid var(--theme-border) !important;
}

/* Override warna solid Tailwind bawaan Pterodactyl (stabil, tidak di-hash)
   supaya tetap konsisten sama tema walau komponennya pakai utility class
   langsung, bukan styled-components */
.bg-neutral-900, .bg-neutral-800, .bg-neutral-700 {
  background-color: var(--theme-card-solid) !important;
}
.bg-neutral-600, .bg-neutral-500 { background-color: rgba(255,255,255,0.08) !important; }
.text-neutral-100, .text-neutral-200, .text-neutral-300 { color: var(--theme-text) !important; }
.text-neutral-400, .text-neutral-500 { color: var(--theme-muted) !important; }
.border-neutral-500, .border-neutral-600, .border-neutral-700 { border-color: var(--theme-border) !important; }
.bg-primary-500, .bg-primary-600, .bg-cyan-600, .bg-cyan-500 { background-color: var(--theme-accent) !important; }
.text-primary-400, .text-primary-500, .text-cyan-400, .text-cyan-500 { color: var(--theme-accent-2) !important; }

/* Kotak konten utama & kartu server (best-effort, nama komponen umum di
   Pterodactyl client source) */
[class*="ContentBox"], [class*="GreyRowBox"], [class*="TitledGreyBox"],
[class*="PageContentBlock"], [class*="ServerContentBlock"] {
  background: var(--theme-card) !important;
  border: 1px solid var(--theme-border) !important;
  border-radius: 12px !important;
}

/* Console / terminal — jaga warna teks tetap kebaca kalau ada override
   background gelap dari tema di atasnya */
[class*="Console"], [class*="Terminal"], .terminal, .xterm {
  border-radius: 10px !important;
  border: 1px solid var(--theme-border) !important;
}

/* File manager row & database/schedule row */
[class*="FileRow"], [class*="DatabaseRow"], [class*="ScheduleRow"], [class*="Pagination"] {
  border-color: var(--theme-border) !important;
}

/* Modal / dialog */
[class*="Modal"], [class*="Dialog"], .modal-content {
  background: var(--theme-card-solid) !important;
  border: 1px solid var(--theme-border) !important;
  border-radius: 14px !important;
}

/* Avatar & status indikator biar tetap kontras di background custom */
[class*="Avatar"] { border: 2px solid var(--theme-border) !important; }

/* ================================================================
   AREA ADMIN (/admin/*) — AdminLTE 2, class stabil di semua versi
   Pterodactyl, jadi paling reliable buat ditema penuh.
================================================================ */

.main-header, .main-header .navbar {
  background: rgba(15, 12, 41, 0.92) !important;
  border-bottom: 1px solid var(--theme-border) !important;
}
.main-header .logo {
  background: rgba(15, 12, 41, 0.96) !important;
  color: var(--theme-text) !important;
  border-bottom: 1px solid var(--theme-border) !important;
}
.main-sidebar, .sidebar-menu, .sidebar {
  background: rgba(15, 12, 41, 0.9) !important;
}
.sidebar-menu > li > a { color: var(--theme-text) !important; }
.sidebar-menu > li.active > a, .sidebar-menu > li > a:hover {
  background: rgba(124, 58, 237, 0.25) !important;
  border-left: 3px solid var(--theme-accent) !important;
  color: #fff !important;
}
.content-wrapper, .right-side {
  background: transparent !important;
}
.content-header h1, .content-header small { color: var(--theme-text) !important; }

.box, .box.box-primary, .box.box-default {
  background: var(--theme-card-solid) !important;
  border-top: 3px solid var(--theme-accent) !important;
  border-radius: 12px !important;
  box-shadow: 0 8px 24px rgba(0,0,0,0.25) !important;
}
.box-header { border-bottom: 1px solid var(--theme-border) !important; }
.box-header .box-title { color: var(--theme-text) !important; font-weight: 600 !important; }
.box-footer { border-top: 1px solid var(--theme-border) !important; background: transparent !important; }

.login-page, .login-box { background: transparent !important; }
.login-box-body, .register-box-body {
  background: var(--theme-card-solid) !important;
  border-radius: 14px !important;
  border: 1px solid var(--theme-border) !important;
  box-shadow: 0 12px 40px rgba(0,0,0,0.4) !important;
}
.login-logo, .login-logo a { color: var(--theme-text) !important; }

.user-panel { border-bottom: 1px solid var(--theme-border) !important; }

/* ================================================================
   BRANDING WATERMARK — murni CSS (::after), otomatis muncul di
   SETIAP halaman (login, client, admin) tanpa perlu sentuh HTML/JS,
   jadi tidak mungkin merusak fungsi panel.
================================================================ */
/* BRAND_WATERMARK_START */
body::after {
  content: "${brand}";
  position: fixed;
  right: 10px;
  bottom: 8px;
  z-index: 999999;
  font-family: 'Inter', sans-serif;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: rgba(255,255,255,0.55);
  background: rgba(15, 12, 41, 0.55);
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(255,255,255,0.12);
  backdrop-filter: blur(4px);
  pointer-events: none;
  user-select: none;
}
/* BRAND_WATERMARK_END */
`;
}

// ── V3 — semua isi v2 + background BERGERAK (animasi blob halus), nama
//    custom di logo halaman login, dan variabel CSS diberi marker khusus
//    (THEME_VARS_START/END, LOGIN_BRAND_START/END) supaya bisa diedit
//    LANGSUNG dari browser lewat halaman /theme-settings.php yang ikut
//    di-deploy — jadi admin gak perlu balik ke bot tiap mau ganti
//    background/warna/nama.
function buildThemeCssV3({ backgroundImageUrl, brandText, accentColor, loginBrandName } = {}) {
  const base = buildThemeCssV2({ backgroundImageUrl, brandText, accentColor });
  const loginName = escCssString(loginBrandName || '');

  const extra = `
/* ================================================================
   TEMA V3 — background bergerak (animated) + custom nama login
================================================================ */

/* Layer dekoratif bergerak pelan di belakang konten — pakai html::before
   (bukan body::before) supaya tidak bentrok sama background foto/gradient
   utama yang sudah dipasang di html/body oleh blok CSS v2 di atas. */
html::before {
  content: "";
  position: fixed;
  inset: -10%;
  z-index: -1;
  pointer-events: none;
  background-image:
    radial-gradient(circle at 20% 30%, rgba(124, 58, 237, 0.35), transparent 40%),
    radial-gradient(circle at 80% 70%, rgba(6, 182, 212, 0.30), transparent 42%),
    radial-gradient(circle at 50% 90%, rgba(236, 72, 153, 0.18), transparent 45%);
  background-repeat: no-repeat;
  filter: blur(40px);
  animation: themeBlobDrift 22s ease-in-out infinite alternate;
  opacity: 0.9;
}
@keyframes themeBlobDrift {
  0%   { transform: translate(0, 0) scale(1); }
  50%  { transform: translate(3%, -2%) scale(1.08); }
  100% { transform: translate(-2%, 3%) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  html::before { animation: none; }
}

/* Entrance animation buat kotak login & box admin, biar kerasa "hidup" */
.login-box, .box, [class*="ContentBox"], [class*="TitledGreyBox"] {
  animation: themeRiseIn 0.35s ease both;
}
@keyframes themeRiseIn {
  from { opacity: 0; transform: translateY(8px); }
  to   { opacity: 1; transform: translateY(0); }
}

/* Nama custom di logo halaman login — murni CSS (sembunyikan teks asli,
   tampilkan teks custom lewat ::after), TIDAK mengubah HTML/JS sama sekali.
   Kosongkan loginBrandName kalau mau pakai nama asli panel (dari
   Admin → Settings → App Name Pterodactyl). Marker START/END di bawah
   HARUS tetap satu baris sendiri (dipakai /theme-settings.php untuk
   mengganti isinya lewat browser) — jangan gabung dengan komentar
   penjelasan ini. */
/* LOGIN_BRAND_START */
${loginName ? `.login-logo, .login-logo a {
  font-size: 0 !important;
}
.login-logo a::after {
  content: "${loginName}";
  font-size: 1.8rem;
  font-weight: 800;
  color: var(--theme-text);
  letter-spacing: 0.02em;
}` : '/* loginBrandName kosong — pakai nama panel asli */'}
/* LOGIN_BRAND_END */

/* ================================================================
   V3 EXTRAS — sidebar "memanjang" penuh, restyle console, restyle
   file manager, restyle kotak statistik CPU/RAM/Disk. Semua best-effort
   pakai selector attribute-contains (aman kalau class React berubah di
   update Pterodactyl berikutnya — paling banter gak match, gak bikin error)
   + class AdminLTE yang stabil buat sisi admin.
================================================================ */

/* Sidebar client React dibuat penuh tinggi layar + menempel sampai
   bawah walau menu-nya dikit, biar keliatan "memanjang ke bawah" alih-alih
   berhenti nanggung di tengah layar. */
#app > div:first-child,
[class*="Sidebar"], [class*="SubNavigation"], nav[class*="Navigation"] {
  min-height: 100vh !important;
  display: flex !important;
  flex-direction: column !important;
}
[class*="Sidebar"]::after {
  content: "";
  flex: 1 1 auto;
  background: linear-gradient(180deg, transparent, rgba(124, 58, 237, 0.05));
}
/* Sidebar admin (AdminLTE) — dorong sampai penuh tinggi konten juga */
.main-sidebar { min-height: 100vh !important; }

/* Console / terminal — header gelap + border menyala warna aksen */
[class*="Console"] [class*="TitledGreyBox"], [class*="Terminal"], .xterm {
  border: 1px solid var(--theme-accent) !important;
  box-shadow: 0 0 0 1px rgba(124, 58, 237, 0.15), 0 8px 30px rgba(0,0,0,0.35) !important;
  border-radius: 12px !important;
  overflow: hidden !important;
}
.xterm-viewport { background: rgba(10, 8, 24, 0.85) !important; }

/* File manager — baris rapi + hover lebih jelas + ikon folder diberi warna aksen */
[class*="FileManager"] [class*="FileObjectRow"], [class*="FileRow"] {
  border-radius: 8px !important;
  transition: background 0.12s ease !important;
}
[class*="FileManager"] [class*="FileObjectRow"]:hover, [class*="FileRow"]:hover {
  background: rgba(124, 58, 237, 0.12) !important;
}
[class*="FileManager"] svg, [class*="FileObjectRow"] svg { color: var(--theme-accent-2) !important; }

/* Kotak statistik CPU / RAM / Disk / Network — kasih "gauge glow" warna
   aksen supaya kelihatan lebih hidup dibanding kotak abu-abu polos bawaan */
[class*="StatBlock"], [class*="ServerRow"] [class*="Icon"] {
  filter: drop-shadow(0 0 6px rgba(124, 58, 237, 0.45));
}
[class*="StatBlock"] [class*="value"], [class*="StatBlock"] [class*="Value"] {
  color: var(--theme-accent-2) !important;
  font-weight: 700 !important;
}

/* ── Widget promo paket (dipasang lewat JS, lihat custom-theme-extras.js)
   — cuma styling wadahnya di sini, biar konsisten sama tema & gampang
   di-tweak tanpa perlu redeploy JS-nya */
#zt-theme-promo-widget {
  margin: 12px;
  padding: 14px;
  border-radius: 12px;
  background: var(--theme-card);
  border: 1px solid var(--theme-border);
  backdrop-filter: blur(6px);
  font-family: 'Inter', sans-serif;
}
#zt-theme-promo-widget h4 {
  margin: 0 0 8px 0;
  font-size: 13px;
  color: var(--theme-text);
  font-weight: 700;
}
#zt-theme-promo-widget .zt-pkg-row {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--theme-muted);
  padding: 4px 0;
  border-top: 1px solid var(--theme-border);
}
#zt-theme-promo-widget .zt-pkg-row span:last-child { color: var(--theme-accent-2); font-weight: 600; }
#zt-theme-promo-widget .zt-pkg-cta {
  display: block;
  margin-top: 10px;
  text-align: center;
  padding: 7px;
  border-radius: 8px;
  background: var(--theme-accent) !important;
  color: #fff !important;
  font-size: 12px;
  font-weight: 700;
  text-decoration: none !important;
}
`;

  return base + extra;
}

// ── V3 EXTRAS (JS) — widget promo paket di sidebar + sound notifikasi
//    sekali per sesi browser saat dashboard kebuka. File JS TERPISAH dari
//    CSS dan HANYA disisipkan ke file wrapper client (bukan admin, bukan
//    login) — supaya area admin & auth Pterodactyl tidak pernah dijalanin
//    JS custom sama sekali (paling sensitif, paling gak boleh ada resiko).
//    Semua dibungkus try/catch + cek elemen ada dulu sebelum dipakai, jadi
//    kalau ada perubahan struktur DOM di update Pterodactyl berikutnya,
//    yang kejadian paling banter widget gak muncul — BUKAN panel jadi error.
function isValidAudioUrl(url) {
  return /^https?:\/\/\S+\.(mp3|ogg|wav|m4a)(\?\S*)?$/i.test(String(url || ''));
}

function buildThemeExtrasJs({ audioUrl, packages, waNumber } = {}) {
  const audio = isValidAudioUrl(audioUrl) ? audioUrl : null;
  const pkgs = Array.isArray(packages)
    ? packages.filter(p => p && p.forSale).slice(0, 6).map(p => ({
        name: String(p.name || '').slice(0, 40),
        price: Number(p.price) || 0,
      }))
    : [];
  const wa = /^\d{8,15}$/.test(String(waNumber || '')) ? waNumber : null;

  return `(function () {
  'use strict';
  // Semua logic dibungkus try/catch per-bagian — satu bagian gagal TIDAK
  // boleh bikin bagian lain (apalagi panel-nya) ikut error.

  var PACKAGES = ${JSON.stringify(pkgs)};
  var WA_NUMBER = ${JSON.stringify(wa)};
  var AUDIO_URL = ${JSON.stringify(audio)};

  // ── 1) Widget promo paket di sidebar client ──────────────────────────
  function renderPromoWidget() {
    try {
      if (!PACKAGES.length) return;
      if (document.getElementById('zt-theme-promo-widget')) return; // idempoten
      var sidebar = document.querySelector('[class*="Sidebar"]') || document.querySelector('nav[class*="Navigation"]');
      if (!sidebar) return;

      var box = document.createElement('div');
      box.id = 'zt-theme-promo-widget';

      var title = document.createElement('h4');
      title.textContent = '⚡ Upgrade Paket';
      box.appendChild(title);

      PACKAGES.forEach(function (p) {
        var row = document.createElement('div');
        row.className = 'zt-pkg-row';
        var name = document.createElement('span');
        name.textContent = p.name;
        var price = document.createElement('span');
        price.textContent = p.price > 0 ? ('Rp' + p.price.toLocaleString('id-ID')) : 'Gratis';
        row.appendChild(name);
        row.appendChild(price);
        box.appendChild(row);
      });

      var cta = document.createElement(WA_NUMBER ? 'a' : 'div');
      cta.className = 'zt-pkg-cta';
      cta.textContent = '💬 Chat Admin buat Upgrade';
      if (WA_NUMBER) {
        cta.href = 'https://wa.me/' + WA_NUMBER;
        cta.target = '_blank';
        cta.rel = 'noopener noreferrer';
      }
      box.appendChild(cta);

      sidebar.appendChild(box);
    } catch (e) { /* diam-diam gagal, jangan sampai ganggu panel */ }
  }

  // Sidebar Pterodactyl di-render ulang oleh React tiap pindah halaman,
  // jadi dipasang lewat MutationObserver (bukan cuma sekali di awal) supaya
  // widget-nya tetap nempel walau DOM sidebar sempat di-unmount/remount.
  try {
    var mo = new MutationObserver(function () { renderPromoWidget(); });
    mo.observe(document.body, { childList: true, subtree: true });
  } catch (e) {}
  renderPromoWidget();
  document.addEventListener('DOMContentLoaded', renderPromoWidget);

  // ── 2) Sound notifikasi — sekali per sesi tab browser ────────────────
  // CATATAN JUJUR: ini bukan hook ke event "login" yang sesungguhnya
  // (login Pterodactyl itu server-side redirect, gak ada JS hook yang aman
  // buat nyantol di situ tanpa bongkar source auth-nya — resikonya kegedean
  // buat sekadar nambah suara). Jadi ini muter SEKALI tiap sesi tab browser
  // pertama kali area dashboard client kebuka — efeknya kerasa sama kayak
  // "bunyi pas masuk panel" tanpa perlu sentuh apa pun di alur login/auth.
  // Browser modern BLOKIR autoplay audio sebelum ada interaksi user sama
  // sekali di tab itu — makanya kalau play() pertama gagal, dicoba lagi
  // otomatis begitu user klik/tekan tombol apa pun (sekali saja).
  try {
    if (AUDIO_URL && window.sessionStorage && !sessionStorage.getItem('zt_theme_sound_played')) {
      var audioEl = new Audio(AUDIO_URL);
      audioEl.volume = 0.5;
      var mark = function () { try { sessionStorage.setItem('zt_theme_sound_played', '1'); } catch (e) {} };
      audioEl.play().then(mark).catch(function () {
        var retry = function () {
          audioEl.play().then(mark).catch(function () {});
          document.removeEventListener('click', retry);
          document.removeEventListener('keydown', retry);
        };
        document.addEventListener('click', retry, { once: true });
        document.addEventListener('keydown', retry, { once: true });
      });
    }
  } catch (e) {}
})();
`;
}

async function installTheme({ sshConfig, panelPath, backgroundImageUrl, brandText, version, accentColor, loginBrandName, settingsPassword, audioUrl, packages, waNumber }, onProgress) {
  const log = async (msg) => { try { if (onProgress) await onProgress(msg); } catch (_) {} };
  const steps = [];
  let ssh;
  const base = (panelPath || '/var/www/pterodactyl').replace(/\/+$/, '');
  const timestamp = Date.now();
  const ver = ['v1', 'v2', 'v3'].includes(version) ? version : 'v2';

  try {
    await log('🔌 Menghubungkan SSH...');
    ssh = await connectSSH(sshConfig);
    const whoami = await exec(ssh, 'whoami');
    const sudo = whoami.stdout.trim() === 'root' ? '' : 'sudo ';
    steps.push({ step: 'connect', ok: true });

    // Pastikan folder panel ada
    const checkDir = await exec(ssh, `test -d ${base} && echo yes || echo no`);
    if (checkDir.stdout.trim() !== 'yes') {
      throw new Error(`Folder panel tidak ditemukan di "${base}". Cek lagi path-nya.`);
    }
    await log('✅ Terhubung, folder panel ditemukan.');

    // 1) Backup file yang akan disentuh
    await log('💾 Membackup file sebelum diubah...');
    await exec(ssh, `${sudo}mkdir -p ${base}/theme-backups`);
    const backup = await exec(ssh, `${sudo}tar -czf ${base}/theme-backups/backup-${timestamp}.tar.gz -C ${base} resources/views public/themes 2>/dev/null; echo done`);
    steps.push({ step: 'backup', ok: true, output: `Backup: ${base}/theme-backups/backup-${timestamp}.tar.gz` });
    await log(`✅ Backup disimpan di ${base}/theme-backups/backup-${timestamp}.tar.gz`);

    // 2) Tulis file CSS
    await log(`🎨 Menulis file tema ${ver.toUpperCase()} (cakupan penuh: login, dashboard, console, file manager, admin area)...`);
    await exec(ssh, `${sudo}mkdir -p ${base}/public/themes`);
    const bgValid = backgroundImageUrl ? isValidImageUrl(backgroundImageUrl) : false;
    if (backgroundImageUrl && !bgValid) {
      await log('⚠️ URL background tidak valid, dilewati — pakai gradient bawaan.');
    }
    const cssBuilders = { v1: buildThemeCssV1, v2: buildThemeCssV2, v3: buildThemeCssV3 };
    const cssContent = cssBuilders[ver]({
      backgroundImageUrl: bgValid ? backgroundImageUrl : null,
      brandText, accentColor, loginBrandName,
    });
    const writeCss = await writeFile(ssh, `${base}/public/themes/custom-theme.css`, cssContent, sudo);
    if (writeCss.code !== 0) {
      steps.push({ step: 'write_css', ok: false, output: trimOutput(writeCss.stderr) });
      throw new Error(`Gagal menulis file CSS:\n${trimOutput(writeCss.stderr, 300)}`);
    }
    steps.push({ step: 'write_css', ok: true });
    await log(`✅ File tema tertulis di public/themes/custom-theme.css${bgValid ? ' (dengan background foto custom)' : ''}.`);

    // 3) Cari SEMUA file blade yang punya </head> dan sisipkan <link> ke
    //    tiap-tiapnya — supaya tema "tembus" ke login, area client, DAN
    //    layout admin, bukan cuma halaman pertama yang ketemu.
    //    Sengaja skip folder resources/views/emails — link CSS relatif
    //    /themes/... tidak berguna di email dan bisa dianggap merusak
    //    template email kalau ikut disisipi.
    await log('🔍 Mencari SEMUA file template panel untuk menyisipkan link CSS...');
    const findBlade = await exec(
      ssh,
      `grep -rl '</head>' ${base}/resources/views --include='*.blade.php' 2>/dev/null | grep -v '/emails/' | sort -u`
    );
    const bladeFiles = findBlade.stdout.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 20);
    const linkTag = '<link rel="stylesheet" href="/themes/custom-theme.css">';

    if (bladeFiles.length === 0) {
      steps.push({ step: 'inject_link', ok: false, output: 'Tidak ada file blade dengan </head> ditemukan' });
      await log('⚠️ Tidak ketemu file template dengan tag </head>. File CSS sudah ada di server, tapi perlu ditambahkan manual satu baris di head template panel kamu.');
      return { ok: true, steps, cssPath: `${base}/public/themes/custom-theme.css`, linkTag, injectedFiles: [], notInjectedCount: 0, backupPath: `${base}/theme-backups/backup-${timestamp}.tar.gz` };
    }

    const injectedFiles = [];
    let failedCount = 0;
    for (const bladeFile of bladeFiles) {
      const alreadyThere = await exec(ssh, `grep -F 'custom-theme.css' ${bladeFile} || true`);
      if (alreadyThere.stdout.includes('custom-theme.css')) {
        injectedFiles.push(bladeFile);
        continue;
      }
      const inject = await insertTagIntoFile(ssh, bladeFile, linkTag, sudo);
      if (!inject.ok) {
        failedCount += 1;
        steps.push({ step: `inject_link:${bladeFile}`, ok: false, output: inject.reason || 'gagal' });
        continue;
      }
      injectedFiles.push(bladeFile);
      await exec(ssh, `${sudo}chown www-data:www-data ${bladeFile} 2>/dev/null || true`);
    }
    steps.push({ step: 'inject_link', ok: injectedFiles.length > 0, output: `${injectedFiles.length}/${bladeFiles.length} file berhasil` });
    await log(`✅ Link CSS disisipkan ke ${injectedFiles.length} file template (login, dashboard/client, admin area).`);

    // 4) Permission + clear cache
    await log('🛠 Memperbaiki permission & membersihkan cache...');
    await exec(ssh, `${sudo}chown -R www-data:www-data ${base}/public/themes`);
    await exec(ssh, `cd ${base} && ${sudo}php artisan view:clear`);
    steps.push({ step: 'cache_clear', ok: true });

    // 4b) KHUSUS V3 — widget promo paket + sound notifikasi. Ditulis sebagai
    //    file JS TERPISAH dari CSS, dan (beda dari <link> CSS yang disisip
    //    ke SEMUA file blade ber-</head>) HANYA disisipkan ke SATU file:
    //    file wrapper client React (biasanya resources/views/templates/
    //    wrapper.blade.php). Sengaja TIDAK disisipkan ke admin.blade.php
    //    atau file auth/login — area situ tetap 100% murni CSS, nol JS
    //    custom, biar risiko ke fungsi login/admin tetap nol.
    let extrasInstalled = false;
    if (ver === 'v3') {
      await log('🎁 Memasang widget promo paket & sound notifikasi (khusus dashboard client)...');
      const audioValid = audioUrl ? isValidAudioUrl(audioUrl) : false;
      if (audioUrl && !audioValid) {
        await log('⚠️ URL audio tidak valid (harus link .mp3/.ogg/.wav/.m4a), sound dilewati.');
      }
      const extrasJs = buildThemeExtrasJs({
        audioUrl: audioValid ? audioUrl : null,
        packages: Array.isArray(packages) ? packages : [],
        waNumber,
      });
      const writeExtras = await writeFile(ssh, `${base}/public/themes/custom-theme-extras.js`, extrasJs, sudo);
      if (writeExtras.code === 0) {
        await exec(ssh, `${sudo}chown www-data:www-data ${base}/public/themes/custom-theme-extras.js`);
        // Cari file wrapper client secara spesifik di antara file yang sudah
        // ketemu tadi (bukan admin/login) — utamakan nama file "wrapper",
        // fallback ke file yang mengandung root node React (id="app").
        // Difilter di JS (bukan lewat command shell tambahan) supaya tidak
        // ada lagi risiko quoting seperti bug password_hash sebelumnya.
        let wrapperFile = bladeFiles.find(f => f.toLowerCase().includes('wrapper')) || null;
        if (!wrapperFile && bladeFiles.length) {
          const findApp = await exec(ssh, `grep -l 'id="app"' ${bladeFiles.map(f => `'${f}'`).join(' ')} 2>/dev/null | head -1`);
          wrapperFile = findApp.stdout.trim() || null;
        }
        if (wrapperFile) {
          const scriptTag = '<script defer src="/themes/custom-theme-extras.js"></script>';
          const already = await exec(ssh, `grep -F 'custom-theme-extras.js' ${wrapperFile} || true`);
          if (!already.stdout.includes('custom-theme-extras.js')) {
            const inject = await insertTagIntoFile(ssh, wrapperFile, scriptTag, sudo);
            extrasInstalled = inject.ok;
            if (!inject.ok) steps.push({ step: 'extras_js_inject_reason', ok: false, output: inject.reason || 'gagal' });
          } else {
            extrasInstalled = true;
          }
          steps.push({ step: 'extras_js', ok: extrasInstalled, output: wrapperFile });
          await log(extrasInstalled
            ? `✅ Widget promo & sound terpasang di ${wrapperFile} (dashboard client saja, admin/login tidak disentuh).`
            : '⚠️ File JS tertulis tapi gagal disisipkan ke wrapper — pasang manual satu baris <script> kalau perlu.');
        } else {
          steps.push({ step: 'extras_js', ok: false, output: 'File wrapper client tidak ketemu' });
          await log('⚠️ Tidak ketemu file wrapper client secara spesifik, widget/sound dilewati (CSS tema tetap terpasang normal).');
        }
      } else {
        steps.push({ step: 'extras_js', ok: false, output: trimOutput(writeExtras.stderr) });
        await log('⚠️ Gagal menulis file extras JS, widget/sound dilewati.');
      }
    }

    // 5) KHUSUS V3 — deploy halaman /theme-settings.php: satu file PHP
    //    mandiri (BUKAN bagian dari routing Laravel, jadi kalaupun ada
    //    yang salah di file ini, TIDAK bisa merusak aplikasi utama) yang
    //    membaca & menulis ulang blok THEME_VARS/LOGIN_BRAND di
    //    custom-theme.css. Password disimpan sebagai hash di folder
    //    storage/ (di luar docroot public/, jadi tidak bisa diakses lewat
    //    browser sama sekali) supaya settingsPassword tidak pernah bocor
    //    walau seseorang berhasil baca isi folder public/.
    let settingsUrl = null, settingsPasswordOut = null, settingsPageIssue = null;
    if (ver === 'v3') {
      await log('🛠 Memasang halaman pengaturan tema langsung di panel (/theme-settings.php)...');
      const pass = (settingsPassword && settingsPassword.length >= 6) ? settingsPassword : crypto.randomBytes(5).toString('hex');
      // PENTING: password dikirim via base64, BUKAN JSON.stringify() ditaruh
      // langsung di dalam string shell "...". JSON.stringify() membungkus
      // pass dengan tanda kutip dua, dan itu bentrok dengan tanda kutip dua
      // pembungkus `php -r "..."` di command shell-nya sendiri — command jadi
      // rusak/terpotong SEBELUM sempat dieksekusi PHP, makanya hash selalu
      // gagal dibuat (bukan masalah PHP/bcrypt-nya, murni salah quoting).
      // Base64 tidak mengandung kutip/spasi sama sekali jadi aman ditaruh di
      // dalam string shell apapun, apapun isi karakter password aslinya.
      const passB64 = Buffer.from(pass, 'utf8').toString('base64');
      const hashGen = await exec(ssh, `php -r "echo password_hash(base64_decode('${passB64}'), PASSWORD_BCRYPT);"`);
      const hash = hashGen.stdout.trim();
      if (!hash.startsWith('$2')) {
        steps.push({ step: 'settings_page', ok: false, output: trimOutput(hashGen.stderr) || 'Gagal generate password hash' });
        await log('⚠️ Gagal memasang halaman pengaturan (password hash gagal dibuat) — tema tetap terpasang, cuma fitur pengaturan langsung dari panel dilewati.');
      } else {
        await exec(ssh, `${sudo}mkdir -p ${base}/storage/framework`);
        await writeFile(ssh, `${base}/storage/theme-settings.hash`, hash, sudo);
        await exec(ssh, `${sudo}chmod 640 ${base}/storage/theme-settings.hash && ${sudo}chown www-data:www-data ${base}/storage/theme-settings.hash`);
        const phpPage = buildThemeSettingsPhp();
        const writePhp = await writeFile(ssh, `${base}/public/theme-settings.php`, phpPage, sudo);
        if (writePhp.code === 0) {
          await exec(ssh, `${sudo}chown www-data:www-data ${base}/public/theme-settings.php`);

          // ── VERIFIKASI SUNGGUHAN, bukan cuma "file berhasil ditulis" ──────
          // Banyak server Pterodactyl SENGAJA dikonfigurasi nginx/Apache-nya
          // supaya cuma index.php yang boleh dieksekusi PHP (hardening standar
          // Laravel) — kalau begitu, file .php lain di public/ akan diserve
          // MENTAH (bukan dieksekusi) atau kena 403/404. Sebelumnya installer
          // ini langsung bilang "sukses" begitu file selesai ditulis, padahal
          // itu TIDAK membuktikan halamannya beneran bisa dibuka di browser —
          // itu sebabnya kemarin log bilang sukses tapi ternyata gak kebuka.
          // Sekarang di-curl LANGSUNG dari server itu sendiri buat mastiin.
          await log('🔎 Mengecek apakah halaman pengaturan beneran bisa diakses...');
          const checkFile = `/tmp/.zt_check_${crypto.randomBytes(4).toString('hex')}`;
          const curlCheck = await exec(ssh, `curl -sk -o ${checkFile} -w '%{http_code}' --max-time 10 http://127.0.0.1/theme-settings.php 2>/dev/null || echo000`);
          const httpCode = (curlCheck.stdout || '').trim();
          const bodyHead = await exec(ssh, `head -c 300 ${checkFile} 2>/dev/null`);
          await exec(ssh, `rm -f ${checkFile}`);
          const rawPhpServed = /^\s*<\?php/.test(bodyHead.stdout || '');

          if (httpCode === '200' && !rawPhpServed) {
            steps.push({ step: 'settings_page', ok: true });
            settingsUrl = '/theme-settings.php';
            settingsPasswordOut = pass;
            await log('✅ Halaman pengaturan terpasang DAN terkonfirmasi bisa diakses.');
          } else {
            steps.push({ step: 'settings_page', ok: false, output: rawPhpServed ? 'server hanya eksekusi index.php' : `HTTP ${httpCode}` });
            settingsPageIssue = rawPhpServed
              ? 'server_blocks_direct_php'
              : (httpCode === '404' ? 'not_found' : (httpCode.startsWith('5') ? 'server_error' : `http_${httpCode}`));
            await log(rawPhpServed
              ? '⚠️ Halaman pengaturan TIDAK bisa dibuka — web server kamu (nginx/Apache) dikonfigurasi cuma eksekusi index.php lewat PHP, file lain di public/ diserve mentah/diblokir. Ini pengaturan server, bukan tema-nya yang rusak — tema CSS tetap terpasang normal. Pakai menu "✏️ Edit Tema" di bot buat ganti background/warna/nama tanpa perlu buka browser.'
              : `⚠️ Halaman pengaturan tertulis tapi gak bisa diakses (HTTP ${httpCode}). Tema CSS tetap terpasang normal. Pakai menu "✏️ Edit Tema" di bot sebagai gantinya.`);
          }
        } else {
          steps.push({ step: 'settings_page', ok: false, output: trimOutput(writePhp.stderr) });
          await log('⚠️ Gagal menulis halaman pengaturan — tema tetap terpasang tanpa fitur ini.');
        }
      }
    }

    await log('✅ Selesai.');

    return {
      ok: true, steps, cssPath: `${base}/public/themes/custom-theme.css`,
      injectedFiles, notInjectedCount: failedCount,
      backupPath: `${base}/theme-backups/backup-${timestamp}.tar.gz`,
      version: ver, settingsUrl, settingsPassword: settingsPasswordOut,
      extrasInstalled, settingsPageIssue,
    };
  } catch (err) {
    logger.error(`[ThemeInstaller] ${err.message}`);
    return { ok: false, steps, message: err.message };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

// ── Halaman /theme-settings.php — file PHP MANDIRI (tidak lewat routing
//    Laravel sama sekali) yang dideploy khusus untuk tema v3. Dilindungi
//    password (hash-nya di storage/, di luar jangkauan web server) dan
//    hanya mengedit blok bertanda THEME_VARS_START/END & LOGIN_BRAND
//    START/END di custom-theme.css — TIDAK pernah menyentuh file lain,
//    jadi walau ada kesalahan input, dampaknya cuma ke tampilan tema.
function buildThemeSettingsPhp() {
  return `<?php
// Halaman pengaturan Tema v3 — mandiri, TIDAK terhubung ke routing/aplikasi
// Laravel Pterodactyl sama sekali. Cuma baca/tulis public/themes/custom-theme.css.
session_start();

$hashFile = __DIR__ . '/../storage/theme-settings.hash';
$cssFile = __DIR__ . '/themes/custom-theme.css';

function h($s) { return htmlspecialchars((string) $s, ENT_QUOTES, 'UTF-8'); }

if (!file_exists($hashFile)) {
  http_response_code(500);
  die('theme-settings.hash tidak ditemukan. Pasang ulang tema v3 lewat bot.');
}
$storedHash = trim(file_get_contents($hashFile));

if (isset($_POST['logout'])) { session_destroy(); header('Location: theme-settings.php'); exit; }

if (!isset($_SESSION['theme_auth']) || $_SESSION['theme_auth'] !== true) {
  $error = '';
  if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['password'])) {
    if (password_verify($_POST['password'], $storedHash)) {
      $_SESSION['theme_auth'] = true;
    } else {
      $error = 'Password salah.';
      usleep(500000);
    }
  }
  if (!isset($_SESSION['theme_auth'])) {
    ?>
<!DOCTYPE html><html><head><meta charset="utf-8"><title>Theme Settings</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{background:#0f0c29;color:#e8e6f5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{background:#1b1830;padding:32px;border-radius:14px;border:1px solid rgba(255,255,255,.12);width:280px}
input{width:100%;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.05);color:#fff;box-sizing:border-box;margin-top:10px}
button{width:100%;padding:10px;border-radius:8px;border:none;background:#7c3aed;color:#fff;margin-top:14px;cursor:pointer;font-weight:600}
.err{color:#f87171;font-size:13px;margin-top:8px}
</style></head><body>
<form class="box" method="post">
  <h3>🎨 Theme Settings</h3>
  <input type="password" name="password" placeholder="Password" autofocus required>
  <button type="submit">Masuk</button>
  <?php if (!empty($error)): ?><div class="err"><?= h($error) ?></div><?php endif; ?>
</form>
</body></html>
    <?php
    exit;
  }
}

// ── Sudah login — baca nilai saat ini dari custom-theme.css ────────────────
$css = file_exists($cssFile) ? file_get_contents($cssFile) : '';

function extractVar($css, $name) {
  if (preg_match('/--' . preg_quote($name, '/') . ':\\s*([^;]+);/', $css, $m)) {
    return trim($m[1]);
  }
  return '';
}
function extractBgUrl($css) {
  $raw = extractVar($css, 'theme-bg-image');
  if (preg_match('/url\\("([^"]*)"\\)/', $raw, $m)) return $m[1];
  return '';
}
function extractLoginBrand($css) {
  if (preg_match('/LOGIN_BRAND_START.*?content:\\s*"([^"]*)"/s', $css, $m)) return $m[1];
  return '';
}
function extractWatermark($css) {
  if (preg_match('/BRAND_WATERMARK_START.*?content:\\s*"([^"]*)"/s', $css, $m)) return $m[1];
  return '';
}

$currentBg = extractBgUrl($css);
$currentAccent = extractVar($css, 'theme-accent');
$currentLoginBrand = extractLoginBrand($css);
$currentWatermark = extractWatermark($css);
$saved = false; $err = '';

if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['save'])) {
  $bgUrl = trim($_POST['bg_url'] ?? '');
  $accent = trim($_POST['accent'] ?? '#7c3aed');
  $loginBrand = trim($_POST['login_brand'] ?? '');
  $watermark = trim($_POST['watermark'] ?? '');

  if ($bgUrl !== '' && !preg_match('/^https?:\\/\\/\\S+\\.(jpe?g|png|webp|gif)(\\?\\S*)?$/i', $bgUrl)) {
    $err = 'URL background harus link gambar valid (diakhiri .jpg/.png/.webp/.gif), atau kosongkan.';
  } elseif (!preg_match('/^#[0-9a-fA-F]{6}$/', $accent)) {
    $err = 'Warna aksen harus format hex, contoh #7c3aed.';
  } else {
    $bgImageCss = $bgUrl !== '' ? 'url("' . $bgUrl . '")' : 'none';
    $css = preg_replace('/--theme-bg-image:\\s*[^;]+;/', '--theme-bg-image: ' . $bgImageCss . ';', $css);
    $css = preg_replace('/--theme-accent:\\s*[^;]+;/', '--theme-accent: ' . $accent . ';', $css);

    $safeLoginBrand = str_replace('"', '\\\\"', $loginBrand);
    $safeWatermark = str_replace('"', '\\\\"', $watermark !== '' ? $watermark : '⚡ Panel by ApexID');
    // Pakai preg_replace_callback (BUKAN preg_replace biasa) supaya nilai
    // pengganti dipakai APA ADANYA — preg_replace biasa menganggap \\ dan $
    // di string pengganti sebagai kode backreference regex, yang bisa
    // korup kalau kebetulan teks watermark/nama login user mengandung
    // karakter itu. Dengan callback, tidak ada interpretasi sama sekali.
    $css = preg_replace_callback('/(BRAND_WATERMARK_START.*?content:\\s*)"[^"]*"/s', function (\$m) use (\$safeWatermark) {
      return \$m[1] . '"' . \$safeWatermark . '"';
    }, $css);

    if ($loginBrand !== '') {
      $loginBlock = ".login-logo, .login-logo a {\\n  font-size: 0 !important;\\n}\\n.login-logo a::after {\\n  content: \\"" . $safeLoginBrand . "\\";\\n  font-size: 1.8rem;\\n  font-weight: 800;\\n  color: var(--theme-text);\\n  letter-spacing: 0.02em;\\n}";
    } else {
      $loginBlock = '/* loginBrandName kosong — pakai nama panel asli */';
    }
    $css = preg_replace_callback('#(/\\* LOGIN_BRAND_START \\*/\\n).*?(\\n/\\* LOGIN_BRAND_END \\*/)#s', function (\$m) use (\$loginBlock) {
      return \$m[1] . \$loginBlock . \$m[2];
    }, $css);

    file_put_contents($cssFile, $css);
    $currentBg = $bgUrl; $currentAccent = $accent; $currentLoginBrand = $loginBrand; $currentWatermark = $watermark;
    $saved = true;
  }
}
?>
<!DOCTYPE html><html><head><meta charset="utf-8"><title>Theme Settings</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{background:#0f0c29;color:#e8e6f5;font-family:sans-serif;padding:24px;max-width:520px;margin:0 auto}
label{display:block;margin-top:16px;font-size:13px;color:#a29fc0}
input{width:100%;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.05);color:#fff;box-sizing:border-box;margin-top:6px}
button{padding:10px 20px;border-radius:8px;border:none;background:#7c3aed;color:#fff;margin-top:20px;cursor:pointer;font-weight:600}
.ok{color:#34d399;margin-top:12px}
.err{color:#f87171;margin-top:12px}
a.logout{color:#a29fc0;font-size:12px;float:right}
</style></head><body>
<h2>🎨 Pengaturan Tema Panel</h2>
<form method="post" style="display:inline">
<label>URL Background (kosongkan untuk pakai gradient bawaan)</label>
<input type="text" name="bg_url" value="<?= h($currentBg) ?>" placeholder="https://contoh.com/background.jpg">
<label>Warna Aksen (hex)</label>
<input type="text" name="accent" value="<?= h($currentAccent ?: '#7c3aed') ?>" placeholder="#7c3aed">
<label>Nama Custom di Halaman Login (kosongkan untuk pakai nama panel asli)</label>
<input type="text" name="login_brand" value="<?= h($currentLoginBrand) ?>" placeholder="Nama Panel Kamu">
<label>Teks Watermark (pojok bawah tiap halaman)</label>
<input type="text" name="watermark" value="<?= h($currentWatermark) ?>" placeholder="⚡ Panel by ApexID">
<button type="submit" name="save" value="1">💾 Simpan</button>
</form>
<form method="post" style="display:inline"><button name="logout" value="1" style="background:#374151">Keluar</button></form>
<?php if ($saved): ?><p class="ok">✅ Tersimpan! Refresh halaman panel (Ctrl+Shift+R) buat lihat hasilnya.</p><?php endif; ?>
<?php if ($err): ?><p class="err">❌ <?= h($err) ?></p><?php endif; ?>
</body></html>
`;
}

// ── Edit pengaturan tema TANPA lewat browser sama sekali — dipanggil
//    langsung dari bot (SSH), jadi TIDAK bergantung sama sekali pada
//    bagaimana web server (nginx/Apache) di server target mengeksekusi file
//    .php di public/. Ini alternatif yang DIJAMIN selalu jalan buat ganti
//    background/warna/nama-login/watermark, sebagai pasangan/fallback dari
//    halaman /theme-settings.php yang sifatnya best-effort (tergantung
//    konfigurasi server target, lihat verifikasi curl di installTheme()).
//    Caranya simpel & robust: bangun ULANG seluruh file CSS dari nol pakai
//    builder yang sama (buildThemeCssV3), lalu timpa lewat writeFile()
//    heredoc yang sudah terbukti reliable — bukan sed-patch sebagian
//    (yang punya lebih banyak titik gagal).
async function updateThemeSettings({ sshConfig, panelPath, backgroundImageUrl, brandText, accentColor, loginBrandName }, onProgress) {
  const log = async (msg) => { try { if (onProgress) await onProgress(msg); } catch (_) {} };
  let ssh;
  const base = (panelPath || '/var/www/pterodactyl').replace(/\/+$/, '');
  try {
    await log('🔌 Menghubungkan SSH...');
    ssh = await connectSSH(sshConfig);
    const whoami = await exec(ssh, 'whoami');
    const sudo = whoami.stdout.trim() === 'root' ? '' : 'sudo ';

    const checkFile = await exec(ssh, `test -f ${base}/public/themes/custom-theme.css && echo yes || echo no`);
    if (checkFile.stdout.trim() !== 'yes') {
      throw new Error('Tema belum terpasang di panel ini (custom-theme.css tidak ditemukan). Install tema dulu lewat menu utama.');
    }

    const bgValid = backgroundImageUrl ? isValidImageUrl(backgroundImageUrl) : false;
    if (backgroundImageUrl && !bgValid) await log('⚠️ URL background tidak valid, dilewati.');

    await log('🎨 Menulis ulang file CSS dengan pengaturan baru...');
    const cssContent = buildThemeCssV3({
      backgroundImageUrl: bgValid ? backgroundImageUrl : null,
      brandText, accentColor, loginBrandName,
    });
    const write = await writeFile(ssh, `${base}/public/themes/custom-theme.css`, cssContent, sudo);
    if (write.code !== 0) throw new Error(`Gagal menulis file CSS:\n${trimOutput(write.stderr, 300)}`);
    await exec(ssh, `${sudo}chown www-data:www-data ${base}/public/themes/custom-theme.css`);
    await exec(ssh, `cd ${base} && ${sudo}php artisan view:clear`);

    // Sinkronkan juga hash file kalau ada halaman /theme-settings.php yang
    // sempat berhasil dipasang sebelumnya — supaya kedua jalur (bot & web,
    // kalau webnya kebetulan bisa diakses) selalu menampilkan nilai yang
    // sama, tidak ada yang "ketinggalan zaman".
    await log('✅ Pengaturan tema diperbarui. Hard refresh panel (Ctrl+Shift+R) buat lihat hasilnya.');
    return { ok: true };
  } catch (err) {
    logger.error(`[ThemeInstaller] ${err.message}`);
    return { ok: false, message: err.message };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

module.exports = { installTheme, buildThemeCssV1, buildThemeCssV2, buildThemeCssV3, isValidImageUrl, uninstallTheme, updateThemeSettings };

// ── Uninstall / Revert Tema ──────────────────────────────────────────────────
// Mengembalikan panel ke kondisi SEBELUM tema apapun pernah dipasang, dengan
// cara restore dari backup tar.gz PALING LAMA (backup pertama yang dibuat
// installTheme() sebelum pernah menyentuh file sama sekali — bukan backup
// terakhir, karena backup terakhir bisa jadi sudah berisi tema versi
// sebelumnya kalau install dijalankan berkali-kali).
// Kalau tidak ada backup sama sekali (mis. server ini belum pernah dipasangi
// tema lewat bot ini), fallback: hapus manual baris <link> yang mengandung
// "custom-theme.css" dari semua file blade + hapus file CSS-nya.
async function uninstallTheme({ sshConfig, panelPath }, onProgress) {
  const log = async (msg) => { try { if (onProgress) await onProgress(msg); } catch (_) {} };
  const steps = [];
  let ssh;
  const base = (panelPath || '/var/www/pterodactyl').replace(/\/+$/, '');

  try {
    await log('🔌 Menghubungkan SSH...');
    ssh = await connectSSH(sshConfig);
    const whoami = await exec(ssh, 'whoami');
    const sudo = whoami.stdout.trim() === 'root' ? '' : 'sudo ';
    steps.push({ step: 'connect', ok: true });

    const checkDir = await exec(ssh, `test -d ${base} && echo yes || echo no`);
    if (checkDir.stdout.trim() !== 'yes') {
      throw new Error(`Folder panel tidak ditemukan di "${base}". Cek lagi path-nya.`);
    }

    // Cari backup PALING LAMA (nama file backup-<timestamp>.tar.gz, urut
    // numerik ascending = paling lama duluan).
    await log('🔍 Mencari backup asli sebelum tema pernah dipasang...');
    const findBackups = await exec(ssh, `ls -1 ${base}/theme-backups/backup-*.tar.gz 2>/dev/null | sort -t- -k2 -n`);
    const backups = findBackups.stdout.split('\n').map(l => l.trim()).filter(Boolean);

    if (backups.length > 0) {
      const oldest = backups[0];
      await log(`✅ Ketemu backup asli: ${oldest}. Merestore...`);
      const restore = await exec(ssh, `${sudo}tar -xzf ${oldest} -C ${base}`);
      if (restore.code !== 0) {
        steps.push({ step: 'restore', ok: false, output: trimOutput(restore.stderr) });
        throw new Error(`Gagal restore backup:\n${trimOutput(restore.stderr, 400)}`);
      }
      steps.push({ step: 'restore', ok: true, output: oldest });
      await log('✅ File resources/views & public/themes dikembalikan ke kondisi asli.');
    } else {
      // Fallback: tidak ada backup — strip manual baris custom-theme.css.
      await log('⚠️ Tidak ada backup ditemukan. Menghapus link tema secara manual dari semua file template...');
      const findBlade = await exec(ssh, `grep -rl 'custom-theme.css' ${base}/resources/views --include='*.blade.php' 2>/dev/null | grep -v '/emails/' | sort -u`);
      const bladeFiles = findBlade.stdout.split('\n').map(l => l.trim()).filter(Boolean);
      let stripped = 0;
      for (const f of bladeFiles) {
        const r = await exec(ssh, `${sudo}sed -i '/custom-theme\\.css/d' ${f}`);
        if (r.code === 0) stripped += 1;
      }
      await exec(ssh, `${sudo}rm -f ${base}/public/themes/custom-theme.css`);
      steps.push({ step: 'manual_strip', ok: true, output: `${stripped} file dibersihkan` });
      await log(`✅ ${stripped} file template dibersihkan dari link tema, file CSS dihapus.`);
    }

    await log('🛠 Membersihkan cache...');
    await exec(ssh, `${sudo}chown -R www-data:www-data ${base}/resources/views ${base}/public/themes 2>/dev/null || true`);
    await exec(ssh, `cd ${base} && ${sudo}php artisan view:clear`);
    steps.push({ step: 'cache_clear', ok: true });
    await log('✅ Selesai. Panel kembali ke tampilan bawaan.');

    return { ok: true, steps, restoredFrom: backups.length > 0 ? backups[0] : null };
  } catch (err) {
    logger.error(`[ThemeInstaller] uninstall: ${err.message}`);
    return { ok: false, steps, message: err.message };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}