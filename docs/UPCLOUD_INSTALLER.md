# UpCloud Pterodactyl Installer (fitur tambahan bot)

Instal & kelola **Pterodactyl Panel** dan **Wings** di VPS UpCloud langsung dari Telegram.
Semua tombol terhubung ke backend nyata: bot melakukan SSH ke VPS dan menjalankan perintahnya.
Teknologi proyek tidak berubah (Node.js + Telegraf + `node-ssh` + database JSON).

## Cara pakai singkat
1. Di Panel: buat Node → tab **Configuration** → **Generate Token** (boleh paste seluruh perintah `wings configure …` ke bot).
2. Telegram: `/ucmenu` (atau tombol **🖥 UpCloud Installer** di menu utama) → **Install Pterodactyl Wings**.
3. Isi data → bot menjalankan **pemeriksaan awal read-only** → tekan **START INSTALLATION**.
4. Setelah sukses: samakan **Node Settings di Panel** sesuai checklist yang ditampilkan bot.

## Akses
Admin/owner bot selalu boleh. User lain harus **di-whitelist** (🛠 Admin UpCloud Installer → User & Whitelist).
Akses terbuka untuk semua user bisa diaktifkan admin, tetapi **tidak disarankan** (bot menjadi jembatan SSH ke IP mana pun).
Wizard hanya berjalan di **chat pribadi**.

## Command
`/ucmenu /installpanel /installwings /diagnostics /checkwings /checkdocker /checknginx /checkssl /checkfirewall /serverstatus /history /cancel`
(`/start /menu /help` tetap milik bot lama.)

## Mode Wings
| Mode | Jalur | Setting Node di Panel |
|---|---|---|
| **Reverse Proxy — HTTP internal (resmi, default)** | Nginx `:443` → `http://127.0.0.1:<internal>` | SSL: ya · **Behind Proxy** · Daemon Port **443** |
| **Reverse Proxy — HTTPS internal (double-TLS)** | Nginx `:443` → `https://127.0.0.1:<internal>` (SSL Wings aktif, sertifikat Let's Encrypt sama) | SSL: ya · Not Behind Proxy · Daemon Port **443** |
| **Direct** | Wings langsung di port publik | SSL: ya · Not Behind Proxy · Daemon Port = port pilihan |

Catatan penting:
* `wings configure` menulis `api.port` = Daemon Port Panel (443). Bot **mengubahnya ke port internal** supaya tidak bentrok dengan Nginx,
  dan pada mode proxy mengaktifkan `ignore_panel_config_updates: true` agar Panel tidak menimpanya kembali.
* SFTP (default 2022) tidak lewat proxy — port itu harus terbuka langsung.
* Domain tidak boleh diproxy Cloudflare (awan oranye). Jika domain punya record AAAA, IPv6 itu harus milik VPS (Let's Encrypt memakai IPv6 lebih dulu).

## Keamanan
* Password SSH, private key, token, dan password admin: **hanya di memori**, terenkripsi AES-256-GCM (kunci acak per proses), pesan Telegram-nya **dihapus** begitu diterima.
* Dikirim ke VPS lewat **stdin**, bukan di string perintah/log. Semua input user di-quote (`shq`) dan divalidasi; tidak ada interpolasi mentah.
* Token dibuang setelah konfigurasi; riwayat/audit hanya metadata (tanpa kredensial).
* Fingerprint host SSH dicatat saat koneksi pertama (TOFU); jika berubah, bot berhenti dan meminta konfirmasi eksplisit.
* IP loopback/private/reserved ditolak. Satu instalasi aktif per VPS dan per user.
* Bot **tidak menghapus data** VPS. File yang diubah dibackup (`*.uc-bak-<waktu>`). Panel yang sudah ada **tidak ditimpa**.
* Pembatalan berlaku di antara langkah (langkah yang sedang berjalan dibiarkan selesai; tidak ada rollback otomatis).
* **SSH key** didukung, termasuk yang **ber-passphrase** (bot mendeteksinya dan meminta passphrase; diperlakukan sama seperti password: terenkripsi di memori, pesan dihapus). Format key: OpenSSH/PEM; PKCS#8 terenkripsi mungkin perlu dikonversi (`ssh-keygen -p -o -f <key>`).
* Disarankan memakai **SSH key sementara** khusus instalasi, lalu hapus; hapus juga token Wings di Panel setelah selesai.

## Verifikasi (bukan sekadar "perintah selesai")
Service aktif → API Wings lokal membalas → **dari host bot**: HTTPS publik dengan validasi sertifikat penuh + banner SFTP.
Jika port publik tidak terjangkau, hasilnya **bukan SUCCESS** dan bot menunjuk Firewall UpCloud.
Heartbeat node (ikon hijau di Panel) hanya bisa dipastikan dari Panel — bot menyebutkannya, tidak mengklaimnya.

## Firewall UpCloud
Firewall UpCloud berada di luar VM; UFW "allow" tidak menjamin port terbuka. Bot mengukur dengan **probe eksternal dari host bot**.
Membaca aturan UpCloud (opsional, hanya-baca): isi `UPCLOUD_API_USER` dan `UPCLOUD_API_PASSWORD` (subaccount API) lalu berikan UUID server di Firewall Checker.

## Variabel .env (semua opsional)
```
UC_PANEL_VERSION=v1.15.2      # versi Panel 1.x yang di-pin
UC_WINGS_VERSION=latest       # atau v1.13.x
UC_MAX_JOBS=3                 # instalasi paralel
UC_MAX_LIGHT_JOBS=6           # pemeriksaan paralel
UC_WIZARD_TTL_MIN=20          # kedaluwarsa sesi wizard
UC_CRED_TTL_MIN=10            # lama kredensial di memori untuk tombol lanjutan
UC_WINGS_API_HOST=0.0.0.0     # isi 127.0.0.1 agar port internal hanya lokal (mode proxy)
UC_ALLOW_PRIVATE_TARGETS=false
UC_DEFAULT_TIMEZONE=Asia/Jakarta
UPCLOUD_API_USER=
UPCLOUD_API_PASSWORD=
```

## Struktur kode
`commands/ucinstaller.js` (telegram_handlers) · `services/ucinstaller/`: `sessions` (user_sessions), `sshManager`, `panelInstaller`, `wingsInstaller`,
`dockerManager`, `nginxManager`, `sslManager`, `firewallChecker`, `serverDiagnostics`, `installationWorker`, `history` (installation_history),
`access` + `actions` (admin/whitelist & aksi), `validators`, `yamlPatch`, `templates`, `netProbe`, `flows`, `report`, `ui`, `config`.
Database baru: `uc_installations.json`, `uc_hosts.json`, `uc_settings.json`.

## Pengujian
`npm test` — 42 tes otomatis (validator, patch YAML, template Nginx, alur Wings/Panel di VPS tiruan, wizard Telegram end-to-end,
anti-kebocoran rahasia, kontrol akses, lock per-VPS). **Tes ini memakai VPS tiruan; belum menggantikan uji nyata di UpCloud.**

Checklist uji nyata (wajib sebelum dipakai ke server berisi data), pakai VPS sekali pakai:
- [ ] Ubuntu 22.04 · [ ] Ubuntu 24.04 · [ ] IPv4 saja · [ ] IPv4+IPv6 (dengan/ tanpa AAAA)
- [ ] VPS baru tanpa Docker · [ ] sudah ada Docker · [ ] sudah ada Wings (jalankan ulang)
- [ ] Firewall UpCloud menutup 80/443 (harus gagal jujur dengan solusi) · lalu dibuka (harus sukses)
- [ ] Mode Proxy HTTP · Proxy HTTPS · Direct, masing-masing: node hijau di Panel, buat server, buka console & file manager & SFTP
- [ ] Renew: SSL Manager → Simulasi Renew (dry-run) sukses
- [ ] Panel: instal di VPS baru, login, Panel ke-2 di VPS yang sama harus ditolak

## Troubleshooting cepat
| Gejala | Penyebab umum | Solusi |
|---|---|---|
| Gagal SSL "Port 80 tidak terjangkau" | Firewall UpCloud memblokir TCP 80 | Buka 80/443 di panel UpCloud |
| "Domain ... ≠ IP VPS" | A record salah / belum propagasi / Cloudflare oranye | Perbaiki DNS, tunggu, periksa ulang |
| Wings `address already in use` | `api.port` = 443 bentrok dengan Nginx | Jalankan Install Wings ulang (bot mengubah ke port internal) |
| Node merah di Panel padahal sukses | Daemon Port/SSL/Behind Proxy di Panel tidak sesuai checklist | Samakan Node Settings sesuai checklist bot |
| "Fingerprint SSH berubah" | VPS di-reinstall atau MITM | Percayai hanya bila memang reinstall |
