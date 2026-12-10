<!-- coderabbit-ai-generated:v1 -->

# APXID Cloud Store dari Telegram

## Admin: penjualan dan harga

Buka **Panel Admin → Settings → API, Token & Cloud** dari percakapan pribadi bot. Untuk transaksi sungguhan, lakukan transaksi uji gateway sebelum membuka toko ke pelanggan.

1. **QRIS bawaan:** Cloud Store mengambil kunci yang sudah dipakai di `settings.js` saat tidak ada kunci terpisah.
2. **Sumber di panel:** Admin dapat melihat apakah Cloud Store memakai konfigurasi lama atau kunci yang ditetapkan Owner. Kunci tidak ditampilkan.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:43a1c5e3f757a128e1cd05c0289c1568ec7d706823ed94e9889b2d9fe1d4c0d5 -->

3. **Aktifkan VPS + RDP:** Buka kedua jenis penjualan sekaligus dari panel **Penjualan Cloud**. Saldo tetap bisa dipakai saat QRIS belum tersedia.

<!-- /coderabbit-ai-generated:v1 -->
4. **Uji koneksi QRIS:** Periksa kredensial tanpa membuat invoice.
5. **Kembali ke QRIS bawaan:** Owner dapat melepas konfigurasi terpisah setelah semua invoice dan pemeriksaan pembayaran selesai.
6. **Pengaturan RDP tanpa JSON:** Di **Atur Harga VPS → Atur harga RDP**, pilih paket dan image Ubuntu yang ditampilkan Civo.
7. **Pratinjau harga tiap tier:** Ketik biaya RDP tambahan per 30 hari. Harga dasar VPS tetap utuh. Bot memeriksa ketersediaan image saat menyimpan.

## Pelanggan: beli layanan dan pasang aplikasi

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:73c94bc80fcfc14f5f1eef3cd7a851bf22c41fef97dba14f0f8449e5728d88c3 -->

8. **Tahap pembelian:** Pilih paket, lengkapi konfigurasi, lalu pilih **Saldo Bot** atau **QRIS**. Setelah pembayaran terverifikasi, pembuatan berjalan otomatis dan bot mengirim struk. Jika stok berubah, pilih alternatif atau coba cek stok lagi. Pembayaran lewat saldo juga bisa dikembalikan ke dompet dari pesanan tersebut.

<!-- /coderabbit-ai-generated:v1 -->
9. **Ringkasan pembelian ringkas:** Bandingkan spesifikasi, region, OS, garansi, subtotal, dan akses sebelum melanjutkan. Tombol kembali mengarah ke pemilihan paket atau OS sebelumnya.
10. **Instalasi opsional:** Buka **Layanan Saya → Kelola VPS → Instal aplikasi** pada VPS aktif. Pilih **Lewati** jika hanya membutuhkan VPS.
11. **Panel Pterodactyl:** Ubuntu 22.04/24.04, domain mengarah ke IPv4 VPS, DNS only, dan port 80/443 tersedia. Wings dipasang terpisah. Lihat [dokumentasi Pterodactyl](https://pterodactyl.io/).
12. **cPanel & WHM:** Gunakan AlmaLinux 9 x86_64 bersih dengan RAM 4 GB dan setidaknya 40 GB kosong. Siapkan hostname dan [lisensi cPanel serta syarat instalasi](https://docs.cpanel.net/installation-guide/system-requirements-almalinux/).
13. **Hermes Agent:** Gunakan Ubuntu 24.04 atau Debian 12. Bot memasang aplikasi ke pengguna Linux khusus. Lanjutkan pengaturan model sesuai [panduan Hermes Agent](https://hermesagent.com/docs/getting-started/quickstart).
14. **RDP Linux setelah pembelian:** Pasang Xfce dan xrdp pada Ubuntu 24.04/Debian 12 dengan RAM 4 GB dan setidaknya 10 GB kosong. Gunakan terowongan SSH untuk mengakses desktop. Paket RDP Linux yang dibeli langsung sudah memiliki alur desktop tersendiri.
15. **Periksa VPS dan fingerprint SSH:** Buat cadangan sebelum memasang. Ambil fingerprint Ed25519 melalui konsol provider. Bot memeriksa kepemilikan, status VPS, IP, dan fingerprint sebelum pemasangan. Untuk wizard ini, gunakan sandi SSH sementara pada akun root atau akun dengan sudo tanpa sandi di port 22.
16. **Riwayat dan hasil instalasi:** Instalasi berjalan di latar belakang. Buka riwayat untuk melihat status. Untuk hasil yang membutuhkan sandi awal, bot mengirim satu pesan pribadi terlindungi. Jika pesan tidak tiba, reset sandi melalui konsol VPS. Sandi SSH tidak disimpan ke database.

## Pelanggan: subdomain Cloudflare

17. **Tautkan satu zona:** Dari **Domain & DNS**, pilih **Hubungkan Cloudflare pakai Zone ID**. Gunakan [Zone ID](https://developers.cloudflare.com/api/zones/methods/get/) dan [API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) dengan **Zone:Read** serta **DNS:Edit** pada zona tersebut. Bot hanya membuka akses ke zona yang dipilih.
18. **Buat subdomain dari VPS:** Gunakan **Cloudflare · gunakan IP VPS** untuk menyalin IPv4/IPv6 dari detail VPS. Anda juga bisa mengetik target sendiri dari menu DNS.
19. **Pratinjau A, AAAA, dan CNAME:** Pilih DNS only dengan TTL 300 detik atau otomatis, atau aktifkan proxy Cloudflare jika sesuai. Periksa nama lengkap dan target sebelum konfirmasi.
20. **Cegah record ganda dan periksa hasil:** Record yang identik dibiarkan apa adanya. Konflik ditangani dari editor DNS. Bot menunjukkan apakah resolver melihat hasil setelah Cloudflare menerima perubahan.

Pemeriksaan mesin aplikasi, pembayaran, dan propagasi dari provider sungguhan perlu diuji di lingkungan produksi uji sebelum dijanjikan kepada pembeli.