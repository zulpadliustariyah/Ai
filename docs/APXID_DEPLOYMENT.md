<!-- coderabbit-ai-generated:v1 -->

# Deployment APXID: bot, portal, API dan worker

Pakai Node.js 24, termasuk `node:sqlite`, serta `npm ci` dari lockfile yang sama. Salin [contoh environment](../deploy/apxid.env.example) ke pengaturan privat. Jangan commit `.env`, token, kunci atau database. Semua proses harus berbagi data lokal persisten pada `DB_DIR`; jika memakai `CLOUD_DB_PATH`, set path dan kuncinya secara konsisten. Bagi akses file melalui UID/GID atau volume lokal bersama. Jangan gunakan NFS untuk SQLite atau menyalin database yang dibiarkan divergen antar host.

| Service | Start | Bukti siap |
| --- | --- | --- |
| Bot + transaksi | `npm run bot` atau `npm start` | Balasan `/start`, serta heartbeat pada portal saat portal aktif |
| Web + REST | `npm run web` | `GET /healthz` dan status publik |
| Worker webhook opsional | `npm run worker` | Heartbeat worker dan riwayat pengiriman |
| Supervisor satu container | `npm run stack` | Bot dan web dijalankan sebagai child independen; child yang gagal dimulai ulang |

## A. Pterodactyl: allocation, IP dan port

1. Gunakan Node.js Egg atau image Node.js 24 yang diizinkan Wings. Cek `node --version`, unggah checkout tepercaya, lalu jalankan `npm ci`. Lihat [dokumentasi Pterodactyl](https://pterodactyl.io/) untuk allocation, mount dan Egg.
2. Pilih allocation yang diberikan operator. Set `APX_WEB_HOST=0.0.0.0`. Port dipilih dari `APX_WEB_PORT`, lalu `SERVER_PORT`, lalu 3000. APXID tidak membuka firewall atau membuat allocation sendiri.
3. Jika hanya satu server/volume, set Startup Command **npm run stack**. Untuk dua server, gunakan **npm run bot** dan **npm run web**. Minta mount lokal bersama kepada admin Wings; jangan menjalankan dua bot polling dengan token yang sama.
4. Set `BOT_TOKEN` pada bot, dan `OWNER_IDS` serta `ADMIN_IDS` sesuai konfigurasi bot/web. Set `APX_WEB_PUBLIC_URL` pada bot dan web untuk mengaktifkan login dan antrean pembelian API.
5. Cek `curl -fsS http://SERVER-IP:PORT/healthz` serta halaman publik. Login/bearer memerlukan HTTPS, kecuali mode pengembangan loopback (`APX_WEB_LOCAL_HTTP=1` dengan origin `http://localhost:3000`).
6. Jika port konflik, aplikasi melaporkan kesalahan; pilih allocation lain atau hentikan proses lama melalui Console. Gunakan Console untuk log dan restart, bukan perintah privileged dari aplikasi.

## B. Domain dan HTTPS

1. Arahkan A/AAAA menuju public proxy yang benar, atau CNAME ke hostname yang disediakan. Jangan menambahkan AAAA kalau IPv6 tidak dilayani.
2. Dari **Web Admin → Deployments**, daftarkan domain/subdomain, pasang TXT yang ditampilkan, lalu pilih **Periksa TXT**. Bukti kontrol DNS dicatat; routing belum dianggap aktif.
3. Set `APX_WEB_PUBLIC_URL=https://apxid.example.com`. Contoh konfigurasi tersedia untuk [Caddy](../deploy/Caddyfile.example), [Nginx](../deploy/nginx.example.conf), dan [Traefik](../deploy/traefik.dynamic.example.yml). Lihat juga [referensi reverse proxy Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy).
4. Proxy harus meneruskan Host publik dan `X-Forwarded-Proto: https`. Daftarkan IP peer yang tepat pada `APX_WEB_TRUSTED_PROXIES`; pada Docker, peer bisa berupa IP gateway jaringan privat. Jangan mempercayai semua alamat. HTTP ke HTTPS diarahkan oleh proxy. Jika menggunakan TLS langsung, gunakan sertifikat terpercaya lewat `APX_WEB_TLS_CERT` dan `APX_WEB_TLS_KEY`.
5. Jalankan `curl -fsS https://apxid.example.com/healthz` tanpa melewati TLS, lalu coba login. Untuk 403 cek Host, origin, HTTPS dan IP proxy. Untuk 502 uji port origin dari proses proxy.

Satu proses memiliki satu origin login yang dikonfigurasi. Daftar hostname di registry tidak mengubah routing atau menerbitkan sertifikat.

## C. Cloudflare Tunnel

1. Buat tunnel pada akun yang Anda kuasai dengan mengikuti [dokumentasi Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/).
2. Jalankan `cloudflared` dari service tepercaya. Simpan credential file atau token secara privat di runtime. Contoh file: [cloudflared.example.yml](../deploy/cloudflared.example.yml).
3. Atur Public Hostname menuju `http://127.0.0.1:3000` hanya jika tunnel dan web benar-benar berbagi namespace jaringan. Untuk container terpisah, pakai nama service di jaringan privat atau alamat allocation yang dapat dicapai tunnel.
4. Konfigurasikan URL publik APXID dan IP peer. Cek status di Cloudflare, uji alamat origin dari tunnel, lalu cek `/healthz` dari hostname HTTPS publik.
5. Jika 502, periksa port/bind dan jarak jaringan origin. Jika DNS tidak ditemukan, periksa Public Hostname, record, dan status tunnel. Pembuatan tunnel via API, manajemen token tunnel, serta restart atau renewal sertifikat dari portal masih planned.

## D. VPS, Docker, proses terpisah dan update

- **Ubuntu:** Gunakan pengguna non-root dan sesuaikan [unit bot](../deploy/apxid-bot.service), [unit web](../deploy/apxid-web.service), path Node dan environment. Jalankan service melalui systemd. Lihat `journalctl -u apxid-web` dan `journalctl -u apxid-bot`.
- **Docker:** Siapkan `.env` privat lalu jalankan `docker compose up -d --build`. Volume bernama dipakai bersama. Publikasi port default hanya loopback host; set `APX_PUBLISHED_PORT` bila konflik. Pakai proxy atau tunnel untuk publik. Saat migrasi dari instalasi lama, pindahkan data serta kunci sebagai satu pasangan.
- **Worker:** Untuk webhook terpisah, set `APX_WEBHOOK_EXTERNAL_WORKER=1` pada web dan jalankan **npm run worker** dengan volume dan allowlist yang sama. Transaksi dan polling pembayaran tetap milik bot untuk menjaga writer saldo tunggal.
- **Restart:** Restart satu service, lalu uji service lainnya. Cek log, heartbeat dan `/healthz`. Job wallet yang sudah tercatat diteruskan bot dengan ID pesanan yang sama.
- **Backup dan upgrade:** Cadangkan JSON bot, SQLite Cloud, SQLite developer, dan kunci Cloud/developer bersama. Gunakan snapshot yang konsisten atau hentikan writer sebelum menyalin SQLite. Untuk update manual, pin commit Git tepercaya, instal dependensi, restart service, kemudian cek health. Jangan mengganti file environment atau volume produksi. Cocokkan skema sebelum rollback; auto-deploy GitHub masih planned.
