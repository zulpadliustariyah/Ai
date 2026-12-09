# UpCloud Pterodactyl Installer (fitur baru)

- Menu Telegram **🖥 UpCloud Installer** (`/ucmenu`, tombol di menu utama untuk admin/whitelist).
- Auto-install **Pterodactyl Panel** (pin 1.x) dan **Wings** (token + Node ID, `wings configure`), Docker resmi, Let's Encrypt, Nginx reverse proxy.
- Mode: Reverse Proxy (HTTP internal resmi / HTTPS internal) dan Direct.
- Progress live (1 pesan, `editMessageText`), verifikasi dari internet, riwayat, Server Diagnostics, SSL Manager, Reverse Proxy Manager, Firewall Checker, Server Status.
- Admin: statistik, aktivitas, whitelist/blokir, pengaturan, status worker.
- Perubahan pada file lama (minimal): `index.js`, `commands/start.js`, `handlers/callback.js`, `handlers/text.js`, `services/database.js` (3 koleksi baru + override `DB_DIR`), `package.json` (script test).
- Dokumentasi lengkap: `docs/UPCLOUD_INSTALLER.md`.

---

# 🆕 Ringkasan Fitur Baru

Semua fitur di bawah mengikuti pola & konvensi kode yang sudah ada (MarkdownV2,
session-based flow, `db.logActivity`/`logAudit`, dsb) supaya nyambung mulus
dengan sistem yang sudah jalan.

## 🖧 Terkait Node

- **Auto pilih node "paling kosong"** — di layar pilih node (saat claim panel)
  sekarang ada tombol `🎲 Auto (recommended)` di paling atas. Bot menghitung
  skor free RAM/disk tiap node (pakai data `allocated_resources` yang sudah
  dikembalikan panel di endpoint `/nodes`, jadi tanpa API call tambahan) dan
  otomatis milih yang paling longgar. User tetap bisa pilih manual seperti biasa.
  - `services/pterodactyl.js` → `pickEmptiestNode()`
  - `commands/panel.js` → `selectNode(ctx, 'auto')`

- **Early-warning saat node di-maintenance** — begitu admin nyalain
  maintenance mode di node yang ada server aktifnya, bot otomatis DM semua
  admin/owner (+ log group kalau ada) berisi daftar server yang kepengaruh,
  supaya bisa dipindah/backup manual. (Pterodactyl API belum punya cara
  auto-migrate server antar node, jadi ini murni early-warning seperti yang
  diminta.)
  - `commands/admin.js` → `notifyAffectedServers()`

- **Statistik node untuk admin** — daftar node (`adm_nodes`) sekarang nampilin
  mini progress-bar pemakaian RAM & Disk per node (`▓▓▓▓▓▓░░░░ 62%`) biar
  langsung kelihatan node mana yang mulai penuh.

## 🕳️ Nutup Lubang di Sistem

- **Premium expiry auto-check** — cron baru (default tiap jam,
  `PREMIUM_EXPIRY_CRON`) ngecek `premium.json`, otomatis hapus entry yang
  sudah `expiredAt`-nya lewat, dan DM user bahwa statusnya sudah turun jadi
  user biasa.
- **Reminder H-1 sebelum premium habis** — cron harian (default jam 9 pagi,
  `PREMIUM_REMINDER_CRON`) DM user yang premium-nya bakal habis dalam ~24 jam
  ("mau perpanjang?"), sekali per user (flag `remindedExpiry` biar gak dobel).
- **Panel gratis idle auto-suspend** — opsional, default **mati**
  (`FREE_PANEL_MAX_IDLE_DAYS=0`). Kalau diisi > 0, panel gratis (non-premium)
  yang gak ada aktivitas dari bot (buka info server / power control) selama
  X hari otomatis di-suspend + owner di-DM. Aktivitas dicatat lewat
  `db.touchServerActivity()` yang dipanggil tiap kali user buka info panel
  atau start/stop/restart server.

## 📆 Fitur Harian

- **Backup management per-server (self-service)** — menu *Panel Saya* → info
  server → tombol `💾 Backup`: list, create, download (link sementara), dan
  delete backup lewat Client API. Semua user bisa kelola backup panel mereka
  sendiri, gak perlu ke admin.
- **Reset password self-service** — tombol `🔑 Reset Password` di info
  server. Ada layar konfirmasi + cooldown (default 1 jam,
  `RESET_PASSWORD_COOLDOWN`) biar gak disalahgunakan buat spam reset.
- **Transfer panel ke user lain** — tombol `🔁 Transfer Panel`. Owner
  panel masukin Telegram ID tujuan (harus sudah pernah `/start` bot),
  konfirmasi, lalu kepemilikan panel (di sisi bot) langsung pindah dan
  user baru dapat notifikasi.
- **Notifikasi server down/crash** — cron polling (default tiap 5 menit,
  `SERVER_MONITOR_CRON`) ngecek status tiap server. Kalau offline beberapa
  kali berturut-turut (`SERVER_MONITOR_OFFLINE_THRESHOLD`, default 2×, biar
  gak false-positive), owner di-DM. Begitu online lagi, owner dapat notif
  recovery juga.

## 🛠️ Fitur Admin

- **Search & filter server** — tombol `🧮 Filter` baru di daftar server
  admin: filter cepat by status (Aktif/Suspended) atau by node, lengkap
  dengan pagination.
- **Export data ke CSV** — tombol `📤 Export CSV` di daftar User & daftar
  Server admin, langsung kirim file `.csv` (users atau servers) ke chat.
  Berguna buat laporan/rekap tanpa perlu akses database manual.

## ✨ Bonus dari saya

- **Aktivitas tracking** (`lastActiveAt` per server) — selain buat idle
  auto-suspend, field ini juga ikut di-export di CSV server jadi admin bisa
  lihat kapan terakhir tiap panel "disentuh".
- **Recovery notification** — bukan cuma notif pas down, tapi begitu server
  balik online setelah sempat down, owner otomatis dapat kabar juga (jadi gak
  perlu nebak-nebak apa server-nya udah nyala lagi).

## ⚙️ Env Baru (lihat `.env.example`)

```
PREMIUM_EXPIRY_CRON=0 * * * *
PREMIUM_REMINDER_CRON=0 9 * * *
FREE_PANEL_MAX_IDLE_DAYS=0
FREE_PANEL_IDLE_CRON=30 3 * * *
SERVER_MONITOR_ENABLED=true
SERVER_MONITOR_CRON=*/5 * * * *
SERVER_MONITOR_OFFLINE_THRESHOLD=2
RESET_PASSWORD_COOLDOWN=3600
TRANSFER_PANEL_COOLDOWN=86400
```

## ⚠️ Catatan

- Semua file sudah lolos syntax check (`node -c`) dan require-graph smoke
  test (load semua module + test logic `pickEmptiestNode`, `usageBar`,
  `toCsv`, keyboard baru) — tapi **belum dites langsung ke bot Telegram &
  panel Pterodactyl asli** karena environment ini gak ada akses jaringan.
  Disarankan tes dulu di server staging sebelum production, terutama:
  - flow claim panel (auto-pick node)
  - reset password (pastikan `PTERO_APP_KEY` punya izin update user)
  - backup per-server (pastikan `PTERO_CLIENT_KEY` valid & fitur backup
    aktif di panel/node)
  - cron idle auto-suspend (coba set `FREE_PANEL_MAX_IDLE_DAYS` kecil dulu di
    staging sebelum dipakai di production)

---

# 💰 Update: Deposit, Node Premium, Katalog & Payment Gateway QRIS

Fitur besar berikutnya: sistem saldo/dompet, jual node & paket panel
berbayar, jual akun Premium, dan katalog produk umum (VPS, akun cloud,
dll) — semuanya bisa dibayar pakai saldo bot atau QRIS otomatis.

## 🧩 Arsitektur baru

- `services/apexid.js` — client ke payment gateway ApexID (header
  `X-API-Key`, `POST /create-qris`, `POST /check-payment`, QR dirender
  dari `qris_payload`). **Nama provider tidak
  pernah ditampilkan ke user** di pesan bot manapun — hanya dipakai
  internal di kode. Semua teks user-facing cukup bilang "QRIS Otomatis".
- `services/payments.js` — logika bisnis: bikin invoice deposit/order,
  bayar pakai saldo, fulfillment otomatis (isi saldo / aktifkan premium
  / kirim produk katalog / lanjutkan pembuatan panel), dan poller
  status pembayaran (`pollPendingPayments`, jalan tiap
  `QRIS_POLL_INTERVAL_SEC` detik lewat `scheduler/cron.js`).
- `commands/store.js` — UI Toko: menu Dompet (deposit/WD/riwayat), beli
  Premium, Katalog produk.
- `services/database.js` — koleksi baru: `wallet_tx`, `deposits`,
  `withdrawals`, `node_sales`, `catalog`, `orders` + helper lengkap.

## 💰 Dompet & Deposit

- Menu baru **💰 Dompet Saya**: lihat saldo, deposit (nominal cepat atau
  custom), tarik saldo (WD), riwayat transaksi.
- Deposit selalu lewat QRIS: bot bikin invoice, tampilkan QR + **nominal,
  biaya layanan, dan total bayar** (fee selalu ditampilkan ke user sesuai
  permintaan, tapi nama gateway tidak disebut). Status dicek otomatis
  tiap ±20 detik, saldo langsung masuk begitu lunas.
- **WD hanya bisa diajukan user, wajib persetujuan admin.** Saldo ditahan
  saat WD diajukan; kalau admin tolak, saldo otomatis dikembalikan.
- Admin bebas tambah/kurangi saldo user manual (mis. hasil transfer di
  luar bot) lewat menu **⚙️ Settings → 💰 Wallet & WD**.

## 🖧 Node Premium (node yang dijual)

- Admin bisa menandai node Pterodactyl mana yang **dijual** (berbayar,
  dengan paket & harga sendiri) vs **gratis** (claim biasa seperti
  sekarang) lewat **⚙️ Settings → 🖧 Node Sales**.
- Saat user claim panel dan sampai di layar pilih node, node yang dijual
  ditandai 💰 dengan nama tampilan custom (mis. "SG OPTIMAL"). Begitu
  dipilih, user diminta pilih paket khusus node itu, lalu bayar (saldo
  atau QRIS) — setelah lunas, bot otomatis lanjut ke input
  username/password seperti flow claim biasa, lalu panel langsung
  dibuat di Pterodactyl.
- Node yang tidak dikonfigurasi tetap berjalan seperti sebelumnya (gratis,
  tanpa perubahan perilaku).

## 📦 Paket berbayar (mis. Unlimited Rp8.000)

- Field baru di setiap paket: `price` dan `forSale`. Paket **Unlimited**
  sekarang default `forSale: true, price: 8000` — muncul di daftar paket
  untuk semua user (ditandai 💰), bukan cuma admin/owner lagi.
- Admin bisa ubah harga/status jual paket apa pun lewat
  **⚙️ Settings → 💲 Harga Paket**.
- Kalau paket forSale dipilih di node gratis, user tetap diminta bayar
  dulu sebelum panel dibuat (lewat saldo/QRIS), node-nya sendiri tidak
  berubah.

## ⭐ Premium (beli langsung)

- Menu **🛍️ Toko → ⭐ Premium Akun**: harga & durasi default
  Rp25.000 / 30 hari, bisa diubah admin (**⚙️ Settings → ⭐ Harga
  Premium**). Bayar saldo atau QRIS, aktif otomatis begitu lunas.

## 🛍️ Katalog Produk (jual apa saja: VPS, akun cloud, dll)

- Menu **🛍️ Toko → 🛍️ Katalog Produk**: daftar produk dengan harga &
  stok. Produk otomatis **hilang dari daftar / kelihatan "Habis"** kalau
  stok kosong.
- Admin kelola lewat **⚙️ Settings → 🛍️ Katalog Produk**: tambah produk
  (nama, harga, deskripsi), tambah stok (1 baris = 1 item, mis. detail
  akun/kredensial), aktif/nonaktifkan, hapus produk.
- Begitu user bayar (saldo/QRIS), bot **otomatis kirim 1 item stok** ke
  chat user dan menandainya terpakai. Kalau race condition bikin stok
  habis tepat saat proses, dana otomatis di-refund ke saldo.

## ⚙️ Env Baru (lihat `.env.example`)

```
APEXID_ENABLED=true
APEXID_API_KEY=
APEXID_BASE_URL=https://shopee-api-tan.vercel.app
DEPOSIT_MIN=10000
DEPOSIT_MAX=1000000
DEPOSIT_EXPIRY_MINUTES=15
QRIS_POLL_INTERVAL_SEC=20
WITHDRAW_MIN=20000
PREMIUM_PRICE=25000
PREMIUM_DURATION_DAYS=30
UNLIMITED_PANEL_PRICE=8000
```

**Wajib diisi sebelum dipakai:** `APEXID_API_KEY` (API key gateway ApexID). Tanpa ini, semua fitur QRIS akan menolak
dengan pesan "belum dikonfigurasi" — fitur saldo/WD/katalog/premium via
saldo tetap jalan normal.

## ⚠️ Catatan Tambahan

- Endpoint kalkulasi fee (`/v1/payments/calculate`) dari gateway dipakai
  kalau tersedia; kalau gagal/unreachable, bot otomatis jatuh ke
  perhitungan fee lokal (`QRIS_FALLBACK_FEE_PERCENT` /
  `QRIS_FALLBACK_FEE_FIXED`) supaya fitur tetap jalan.
- Belum ada webhook inbound dari gateway (bot ini jalan pakai Telegram
  long-polling, bukan server HTTP publik) — status pembayaran dicek
  lewat **polling aktif** ke endpoint `check-status` tiap
  `QRIS_POLL_INTERVAL_SEC` detik, plus tombol "🔄 Cek Status" manual di
  setiap invoice.
- **Belum dites ke API gateway & Telegram asli** (environment ini tidak
  punya akses jaringan) — hanya lolos syntax check dan require-graph
  smoke test penuh. Sebelum production, test dulu di staging:
  - deposit kecil (mis. Rp10.000) end-to-end sampai saldo masuk
  - beli node premium & pastikan panel benar-benar ke-create di node yang
    benar
  - approve/reject WD
  - tambah stok katalog & beli produk sampai terkirim otomatis


## 🪟 Fitur Baru — Jasa Install Windows di VPS (Docker, dockur/windows)

Menu Toko sekarang punya opsi **"Install Windows (VPS)"** — jasa install
Windows di dalam Docker di VPS milik user sendiri, memakai project
open-source [dockur/windows](https://github.com/dockur/windows).

**Harga default**: Rp1.000 per instalasi (`settings.windowsInstallPrice`,
bisa diubah admin lewat Settings → "🪟 Harga Install Windows", atau env
`WINDOWS_INSTALL_PRICE`).

### Alur

1. User pilih versi Windows (11/11 LTSC/10/10 LTSC/Server 2022/2019/7/XP).
2. User atur spek (RAM/CPU/DISK), akun Windows (username/password), dan
   port (web-viewer & RDP) — atau pakai default bawaan.
3. User kirim data SSH VPS tujuan (host/port/user/password atau private key).
4. **Bot mengecek kompatibilitas VPS SECARA GRATIS sebelum ada biaya
   apapun**: cek flag virtualisasi CPU (vmx/svm), keberadaan & permission
   `/dev/kvm`, RAM, jumlah core CPU, sisa disk, dan bentrok port. Kalau
   VPS tidak lolos (paling umum: provider VPS mematikan nested
   virtualization sehingga `/dev/kvm` tidak ada), user diberi tahu alasan
   spesifiknya dan **TIDAK ditagih sama sekali**.
5. Kalau lolos, user diberi ringkasan + tombol bayar (Saldo/QRIS).
6. Setelah pembayaran sukses, bot SSH ke VPS, install Docker kalau belum
   ada, `docker pull` image `dockurr/windows`, lalu `docker run` dengan
   opsi resmi sesuai README (`VERSION`, `RAM_SIZE`, `CPU_CORES`,
   `DISK_SIZE`, `USERNAME`, `PASSWORD`, device `/dev/kvm` +
   `/dev/net/tun`, `cap-add NET_ADMIN`, port web-viewer & RDP). Progress
   dikirim live ke user via chat.
7. Verifikasi container benar-benar hidup (bukan crash-loop) sebelum
   dianggap sukses; kalau container gagal/tidak stabil, **saldo user
   di-refund otomatis** dan log docker asli ditampilkan biar gampang
   didiagnosa.

### File baru/berubah

- `services/windowsInstaller.js` (baru) — precheck & eksekusi install via SSH.
- `commands/windows.js` (baru) — wizard toko (kumpulkan input, jalankan precheck).
- `services/database.js` — collection `windows_installs` (metadata non-sensitif saja).
- `services/payments.js` — fulfillment order tipe `windows_install` + auto-refund kalau gagal.
- `settings.js`, `index.js`, `commands/admin.js` — harga & admin setting.
- `utils/keyboard.js`, `handlers/callback.js`, `handlers/text.js` — wiring UI.

### ⚠️ Catatan keamanan & operasional

- Kredensial SSH & password Windows disimpan **sementara** di
  `orders.json` (pola yang sama seperti kredensial SSH admin di fitur
  install Node/Panel/Theme yang sudah ada sebelumnya) — **di-redact**
  (diganti `[REDACTED]`) segera setelah dipakai untuk eksekusi instalasi.
  Untuk pembayaran QRIS yang pending, kredensial plaintext bisa nangkring
  beberapa menit sampai order expired/lunas — sama seperti risiko yang
  sudah ada di alur session admin.
- dockur/windows **mutlak butuh KVM** (hardware virtualization) — ini
  BUKAN environment yang jalan di semua VPS. Kebanyakan VPS
  cloud/shared standar TIDAK mendukung nested virtualization. Precheck
  di atas sengaja dibuat ketat (hard-fail kalau `/dev/kvm` tidak ada)
  supaya user tidak pernah membayar untuk instalasi yang pasti gagal.
- **Belum dites ke VPS asli** (environment kerja ini tidak punya akses
  jaringan keluar) — sudah lolos syntax check & require-graph smoke test
  penuh (lihat proses build), tapi sebelum dipakai user beneran, test
  dulu di 1 VPS yang memang punya nested virtualization aktif (banyak
  provider VPS KVM menyediakan opsi ini secara eksplisit) untuk pastikan
  precheck lolos, `docker run` sukses, dan web-viewer di port yang
  ditentukan benar-benar bisa dibuka.

## 🎨 Upgrade — Install Tema Panel: cakupan penuh + background custom + branding

Fitur "Install Tema Panel (SSH)" di admin (Settings) dirombak total —
sebelumnya cuma nempel CSS ke SATU halaman (biasanya cuma halaman depan/
login) dan tampilannya generik. Sekarang:

### Cakupan tema jauh lebih luas ("tembus ke semua sistem")
- CSS disisipkan ke **SEMUA** file blade yang punya `</head>` (login,
  wrapper client app React, layout admin) — bukan cuma file pertama yang
  ketemu. Folder `resources/views/emails` sengaja dilewati (tidak relevan
  buat email, dan supaya tidak mengganggu template email).
- Ditambahkan styling khusus untuk **area admin** (`/admin/*`) yang pakai
  AdminLTE 2 — sidebar, header, box, tabel, tombol, login box — class-nya
  stabil di semua versi Pterodactyl jadi hasilnya konsisten.
- Ditambahkan override warna Tailwind utility class yang stabil
  (`bg-neutral-900`, `text-neutral-200`, dst) dipakai area client React,
  plus selector `[class*="..."]` yang lebih lengkap untuk sidebar,
  console/terminal, file manager, database, modal, dsb.

### Background foto custom
- Saat setup tema, admin sekarang ditanya URL gambar (jpg/png/webp/gif)
  buat dipasang sebagai background di SEMUA halaman panel, otomatis dikasih
  overlay gelap supaya teks tetap kebaca. Bisa dilewati (`default`) untuk
  pakai gradient ungu-biru bawaan. URL divalidasi formatnya, dipakai
  langsung oleh browser user (bukan di-fetch server bot, jadi tidak ada
  risiko SSRF).

### Branding watermark
- Admin bisa set teks watermark kecil (default `⚡ Panel by ApexID`) yang
  otomatis muncul di pojok kanan-bawah di **SETIAP** halaman (login, client,
  admin) lewat CSS `body::after` — murni CSS, tidak sentuh HTML/JS sama
  sekali, jadi mustahil bikin panel error.

### Catatan jujur soal batasan (supaya tidak salah ekspektasi)
- Pendekatan ini tetap **CSS-injection ke panel yang sedang jalan**, BUKAN
  rebuild frontend React. Ini sengaja — cara ini aman (gagal match = tidak
  ada perubahan visual, TIDAK bikin panel error 500), sedangkan rebuild
  frontend penuh berisiko bikin panel benar-benar rusak kalau ada yang
  salah.
- Karena itu, **posisi/urutan elemen di dashboard** (mis. memindahkan menu
  Settings ke tempat lain) TIDAK bisa diubah dengan aman lewat cara ini —
  itu butuh reorder komponen React yang sesungguhnya (rebuild frontend),
  bukan sekadar override style. Yang bisa & sudah dilakukan: styling ulang
  total (warna, background, kartu, spacing, watermark) di semua halaman,
  bukan reorder struktur.
- Kalau ke depan mau reorder struktur beneran, itu perlu pendekatan
  terpisah (custom build frontend Pterodactyl / fork), bukan lagi
  CSS-injection — kasih tau kalau mau saya bantu ke arah situ, tapi
  risikonya jauh lebih tinggi kalau ada yang meleset.
- **Belum dites ke panel Pterodactyl asli** (environment ini tidak punya
  akses jaringan) — sudah lolos syntax check & require-graph smoke test
  penuh, plus unit-test kecil untuk validasi URL background & escaping
  teks branding. Sebelum dipakai ke panel produksi, jalankan dulu ke 1
  panel staging dan cek: halaman login, dashboard client, DAN /admin
  semuanya ketiban tema dengan benar.

---

## 🔌 Catatan Gateway ApexID (wajib dibaca)

Atur env di project Vercel gateway (lalu Redeploy):

```
UNIQUE_CODE_MAX=99
REPLACE_PENDING_SAME_AMOUNT=false
```

- Default gateway `REPLACE_PENDING_SAME_AMOUNT=true`: QRIS baru dengan nominal
  sama akan meng-EXPIRED-kan QRIS PENDING milik user lain. Untuk bot
  multi-user ini bisa membuat pembayaran user hilang.
- `UNIQUE_CODE_MAX` membuat tiap invoice punya nominal bayar berbeda; bot
  otomatis menampilkan selisihnya sebagai biaya (`payable_amount - amount`).
- Nominal minimum gateway = `MIN_AMOUNT` (default 1000).
- Di Vercel, `database.json` berada di `/tmp` dan bisa hilang. Untuk uang
  sungguhan pakai penyimpanan persisten / VPS.
