<!-- coderabbit-ai-generated:v1 -->

# APXID Enterprise Cloud V2

## Audit dan peta dependensi

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:d4e714d2ae577395cba3efc0d4cc76c8d2d525f7e6407d9dbd30ea7506f7d042 -->

| Bagian | Implementasi sebelum V2 |
| --- | --- |
| Telegram | `index.js` menyalakan Telegraf polling. `handlers/callback.js` menangani menu dan `handlers/text.js` melanjutkan sesi. Middleware mendaftarkan pengguna, memeriksa blacklist dan maintenance, serta membatasi request. |
| Admin dan pelanggan | `commands/start.js`, `commands/admin.js`, `commands/store.js`, dan `utils/keyboard.js` mengatur menu, panel, katalog, premium, reseller, voucher, dan wallet. |
| Pembayaran | `services/apexid.js` mengirim request berautentikasi ke ApexID. `services/payments.js` mengecek transaksi dan menjalankan fulfillment lama. `scheduler/cron.js` memeriksa QRIS periodik; repository ini tidak memiliki receiver webhook pembayaran. |
| Database | `services/database.js` memakai file JSON untuk akun Telegram, produk, order, deposit, saldo, dan audit. Mutasi saldo dan pencatatan order terpisah; alur VPS V2 tidak mendebit wallet lama. |
| Cloud dan panel | `commands/linode.js` dan `services/linode.js` menjalankan VPS Linode khusus admin. `services/ucinstaller/` mengelola installer panel melalui SSH. Modul Pterodactyl, Windows dan Linode lama masih memakai routing asal. |
| Scheduler dan backup | Scheduler lama juga mengurus backup JSON, pembersihan sesi, kedaluwarsa premium, dan pemantauan panel. Saat `AUTO_BACKUP=true`, `AUTO_BACKUP_CRON` mengatur jadwal; default pukul 03.00 sesuai zona waktu proses. Backup lama tidak otomatis mencakup database SQLite. |

<!-- /coderabbit-ai-generated:v1 -->

V2 merutekan callback `ec:` ke `commands/cloud.js`, lalu ke layanan akun, DNS, atau commerce. Adapter provider bertanggung jawab untuk kontrak API; semua kredensial dan status transaksi baru disimpan di SQLite. Data pelanggan lama tidak dimigrasikan. SQLite menyimpan pesanan VPS, bukan salinan ulang katalog atau dompet lama.

## Persiapan bot

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:31af3550e675eeea75ba4a47f1c47a3618b990651593d18c216c4afb33953fb8 -->

1. Gunakan **Node.js 24** di Pterodactyl. Jalankan bot seperti biasa dan masuk dengan akun Telegram yang sudah berperan **Admin** atau **Owner**. Untuk instalasi bot yang benar-benar baru, token Telegram dan Owner pertama tetap dibutuhkan agar bot bisa mulai dan mengenali siapa yang berwenang.
2. Di chat pribadi bot, buka **Panel Admin → Settings → API, Token & Cloud**. Untuk instalasi cloud baru, bot menyiapkan kunci enkripsi secara otomatis. Tidak perlu menjalankan perintah OpenSSL, mengisi kunci, atau mengedit `settings.js` untuk menambahkan akun cloud.
3. Pilih **Tambah Akun API**, pilih provider, beri nama akun, lalu kirim token dan konfirmasi setelah lolos uji koneksi. Untuk Cloudflare gunakan token pengguna dengan akses Zone Read dan DNS Edit untuk zone terkait. Jika pesan token masih terlihat, hapus dari kedua sisi dan cabut token bila sudah dibagikan.
4. Untuk mengganti atau menonaktifkan token, buka **Kelola Akun & Token** dan pilih akun. Untuk Civo dan Linode, token pengganti harus berasal dari akun cloud yang sama. Untuk akun berbeda, gunakan **Tambah Akun API**.
5. Simpan database dan kunci pada penyimpanan persisten. Lokasi default kunci otomatis: `database/enterprise-cloud.sqlite.key`. Simpan backup kunci terpisah. Instalasi lama tetap memakai kunci yang sudah dipakai; jika kunci hilang, pulihkan pasangan database dan kunci dari backup. Jika ada rotasi kunci sebelumnya, pertahankan pula kunci lama yang masih dibutuhkan untuk membaca data.

### Membuat layanan sebagai admin

Di **API, Token & Cloud → Buat layanan admin · Rp0**, pilih VPS Civo, RDP Linux, instalasi Windows, atau Game Panel. Bot tidak memotong saldo atau menerbitkan invoice. Provider cloud tetap dapat menagih server. RDP Linux berjalan langsung di VPS; instalasi Windows memerlukan VPS milik sendiri yang lolos pengecekan KVM.

Akun **Linode / Akamai** yang tersimpan langsung tersedia di **Buat VPS Linode**. Gunakan **Batas Biaya Linode** untuk membatasi perkiraan biaya bulanan per VPS termasuk backup.

### Mengatur penjualan dari bot

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:25b7b42252b5b98d3bd80f934c4d1c8394e0a534841ca417eb2400f890bcf565 -->

Buka **Panel Admin → Settings → API, Token & Cloud → Penjualan Cloud**. Cloud Store memakai QRIS dari `settings.js` jika Owner belum menyimpan pengganti tersendiri. Jalankan **Uji koneksi QRIS** untuk mengecek token tanpa membuat invoice. Pilih **Aktifkan VPS + RDP** untuk membuka kedua produk, atau ubah masing-masing status dari panel yang sama.

Jika Cloud Store sudah memakai kunci terpisah, Owner dapat memilih **Gunakan QRIS dari settings.js** setelah semua invoice aktif dan pemeriksaan pembayaran selesai. Jeda penjualan menghentikan invoice baru; pelanggan yang sudah membayar masih dapat memproses pesanan. Lihat [panduan alur Telegram Cloud Store](APXID_CLOUD_TELEGRAM.md) untuk harga RDP, pemasangan aplikasi, dan subdomain.

<!-- /coderabbit-ai-generated:v1 -->

## Menyiapkan penjualan Civo

1. Buka **Panel Admin → Settings → API, Token & Cloud → Atur Harga VPS → Pilih paket VPS**. Pilih akun, region, spesifikasi, dan jaringan yang punya firewall Civo. Pilihan tunggal otomatis dipakai dan muncul di ringkasan.
2. Ketik modal total 30 hari dan harga dasar SUBSLOW dalam rupiah, misalnya `100000 125000`. Masukkan biaya IP, bandwidth, dan biaya operasional dalam modal. Bot menampilkan harga masing-masing tier sebelum penyimpanan dan tetap mempertahankan aturan margin atau promo lama jika ada.
3. Buka **Cek Katalog** untuk memeriksa stok, aturan harga, jaringan/firewall, izin token, dan status QRIS. Pelanggan langsung melihat paket, harga, core, RAM, disk, dan region dari menu **VPS Cloud**. Filter **Pilih RAM** diisi dari spesifikasi yang ditemukan di Civo; ukuran yang belum dipasangi harga bisa dilihat, tetapi belum bisa dibeli. Pilih paket, keluarga OS, dan versi yang tersedia di akun Civo. Harga bisa dilihat saat penjualan dijeda; invoice hanya dibuat jika penjualan aktif dan kapasitas serta harga masih cocok.
4. Untuk pembuatan admin, pilih **Buat VPS Civo** dari menu utama, lalu pilih spesifikasi dan OS, masukkan hostname, dan konfirmasi. Biaya di bot Rp0; provider tetap dapat menagih penggunaan.
5. Gunakan **Pengaturan lanjutan (JSON)** untuk harga berbasis USD/kurs, margin, SSH key, promo, atau image dan biaya tambahan RDP. Untuk server dengan data akun produksi, cek isolasi jaringan dan akses firewall sebelum membuka katalog publik.

- Uji pembayaran melalui gateway sebelum membuka penjualan publik. Bot mencocokkan referensi invoice, status terautentikasi, dan nominal bayar. Respons yang tidak cocok masuk `payment_review` dan tidak memicu provisioning.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:7a02e51950311f737fc0f816e59ac236c34b7587cf18de28a262f17e83a45822 -->

- Pelanggan melihat konfigurasi dan harga, lalu memilih **Bayar dari saldo** atau **Bayar QRIS**. Saldo bot menggunakan dompet yang sama dengan deposit; nominal pembelian saldo tidak mendapat kode unik atau biaya QRIS. Admin tidak perlu menyetujui pesanan yang sudah terverifikasi. Bot memeriksa ulang stok lalu membuat VPS/RDP dengan konfigurasi yang dipilih.
- QRIS mengikuti [Zeetasi Pay](https://zeetasi.qzz.io/docs): bot membuat invoice dengan `POST /create-qris` dan memeriksa lewat `POST /check-payment`. Bot mencocokkan `order_id`, nominal yang dibayar, dan `paid: true` melalui koneksi terautentikasi. URL QR dan halaman bayar dipakai hanya dari host Zeetasi yang dipercaya. Pengaturan host yang sedang dipakai tetap berlaku; untuk menunjuk langsung ke domain Zeetasi, gunakan `APEXID_BASE_URL=https://zeetasi.qzz.io`.
- Pesanan yang sudah terverifikasi sebelum pembaruan ikut diproses dari antrean yang sama. Jika status sebelumnya perlu diperiksa, gunakan **Periksa ulang QRIS** pada pesanan lama. Jangan buat pembayaran baru untuk invoice yang sama.

<!-- /coderabbit-ai-generated:v1 -->
- Bila stok berubah sebelum pembuatan, pelanggan dapat menyetujui konfigurasi lain dengan harga yang sama. Refund yang diproses melalui penyedia pembayaran dapat dicatat di Telegram dengan referensi unik. Pencatatan ini tidak memindahkan dana.
- Jika create tidak pasti, jangan kirim create kedua. Setelah dua menit, admin bisa menjalankan **Rekonsiliasi Civo**; sistem mencari pasangan hostname dan tag unik pada akun/region yang sama. Jika tidak ada kecocokan tunggal, lock tetap aktif. Cocokkan status di Civo sebelum penanganan manual.
- Masa layanan ditampilkan dari tanggal pembayaran. Penghentian, perpanjangan penagihan dan penutupan otomatis pada akhir durasi masih perlu kebijakan operasional. Replacement mencatat ID lama dan baru serta mempertahankan VPS lama.

### Harga hemat dan promo Rp5.000

Setelah memilih spesifikasi di **Atur Harga VPS**, pilih **Harga hemat (+5%)** untuk menghitung harga dasar dari modal total 30 hari. Bot menambahkan 5%, membulatkan ke atas per Rp1.000, lalu menerapkan tier. Cara ini mengganti pengaturan harga, margin, atau promo paket yang diedit. Modal tetap berasal dari biaya akun Civo, termasuk IP, kurs, dan biaya lain; bot tidak menebaknya.

Untuk VPS **1 GB RAM / 1 core**, pilih **Promo 1 GB · Rp5.000**. Setelah admin memasukkan modal, bot menampilkan harga 30 hari (SUBSLOW Rp5.000, MEDIUM Rp6.250, ULTRA Rp8.000) dan selisih modal sebelum meminta konfirmasi. Durasi 60/90 hari tetap mengikuti perhitungan reguler. Harga di katalog belum termasuk biaya QRIS. Pembeli memilih region, RAM, OS, dan versinya dari ketersediaan Civo.

### Klaim garansi VPS

| Tier | Masa garansi | Maksimal penggantian |
| --- | --- | --- |
| SUBSLOW | 1 hari | 1 kali |
| MEDIUM | 7 hari | 2 kali |
| ULTRA | 30 hari | 3 kali |

Pelanggan membuka **Layanan Saya → Garansi & klaim → Ajukan klaim**, memasukkan alasan, lalu mengonfirmasi. Bot memeriksa instance milik pesanan pada akun dan region Civo yang tercatat. Untuk penggantian otomatis, Civo harus melaporkan `ERROR` atau `FAILED` dua kali dengan jeda minimal dua menit. Bot memeriksa lagi sebelum mengirim permintaan pengganti.

VPS aktif, VPS sekadar berhenti, status transisi, dan status Civo yang tidak dapat dipastikan tidak memicu penggantian otomatis. Gunakan tombol **Cek ulang status Civo** jika kondisi berubah. Admin dapat meninjau VPS berhenti sebelum menyetujui penggantian manual. Penggantian yang hasilnya belum pasti perlu direkonsiliasi; bot tidak mengulang permintaan pembuatan secara otomatis. VPS lama dipertahankan dan kuota garansi baru berkurang setelah pengganti tercatat.

### Akses pembeli dan navigasi

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:6bc761d7a9e88cdb000eeed13d5a46c2970d4e79aa0e8ffb1de99640e85c7daa -->

Setelah pembayaran terverifikasi, bot memulai pembuatan otomatis dan mengirim struk. Pelanggan dapat membuka **Layanan Saya** untuk melihat status. Untuk VPS biasa yang tidak dikonfigurasi memakai SSH key, Civo membuat password awal acak. Bot menunggu instance yang sama berstatus aktif dan memiliki IP publik, lalu mengirim IP, OS, username SSH, dan password melalui satu pesan pribadi yang dilindungi dari penerusan. Jika notifikasi **VPS siap** dimatikan, gunakan **Layanan Saya → Kelola VPS → Lihat akses VPS**.

<!-- /coderabbit-ai-generated:v1 -->

Password awal disimpan terenkripsi hingga pengiriman berhasil. Jika hasil pengiriman dari Telegram tidak pasti, periksa chat dahulu dan gunakan **Kirim ulang akses** secara manual. Bot tidak mengulangi pengiriman yang belum bisa dipastikan secara otomatis. Paket lama yang memakai SSH key tetap menggunakan kunci yang dikonfigurasi.

Menu Cloud memakai satu panel aktif, termasuk pilihan RAM, versi OS, dan QRIS. Tombol **Kembali** mengembalikan pengguna ke pilihan sebelumnya. Struk dan akses VPS tetap dikirim sebagai pesan terpisah.

<!-- /coderabbit-ai-generated:v1 -->

## Cakupan dan verifikasi

| Modul | Status |
| --- | --- |
| Multi akun dan kesehatan | Penyimpanan token terenkripsi, validasi, rotasi token, enable/disable, audit. Civo, Cloudflare, Linode, DigitalOcean, Vultr, Hetzner dan UpCloud mempunyai adapter probe; selain Civo, adapter cloud belum ikut penjualan V2. |
| Civo VPS | Inventaris, katalog bertingkat, QRIS, pengecekan stok terakhir, detail, power, tag, snapshot, dan replacement. Verifikasi terhadap akun Civo dan transaksi gateway sungguhan masih pending. |
| DNS | Daftar zone dan record serta tambah/ubah/hapus di Cloudflare/Civo; proxy dan AAAA tersedia pada Cloudflare. Civo dibatasi pada jenis yang didokumentasikan untuk API DNS-nya. Cek publik hanya menunjukkan hasil resolver yang dipakai bot. DNS tidak mendaftarkan domain. |
| UI | Kartu produk untuk VPS, panel, cloud services dan DNS; admin dapat mengganti gambar. Riwayat VPS, invoice, garansi dan tindakan admin tersedia. Layanan Cloud mengarah ke katalog lama. |
| Lanjutan | Penjualan dan allocator lintas provider, integrasi wallet V2, refund otomatis, label marketplace reseller dengan delivery yang terotorisasi, tiket dan analitik terpadu, dan lifecycle penagihan belum selesai. |

Akses aplikasi nyata memerlukan akun Telegram, Civo, Cloudflare, provider lain, serta gateway. Tes lokal mencakup HTTP/JSON, SQLite, isolasi akses, pembayaran, stok dan simulasi timeout. Pratinjau Chromium merekam tampilan percakapan Telegram lokal. Tidak ada akun cloud, transaksi uang, atau DNS produksi yang dibuat sebagai bagian dari validasi.

Referensi resmi: [Civo API](https://www.civo.com/api), [Civo quota](https://www.civo.com/api/quota), [Civo instance](https://www.civo.com/api/instances), [Civo DNS](https://www.civo.com/api/dns), [Cloudflare DNS API](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/), [Cloudflare Verify Token](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/), [Linode Account](https://techdocs.akamai.com/linode-api/reference/get-account), [DigitalOcean API](https://developers.digitalocean.com/documentation/v2/), [Vultr API](https://www.vultr.com/api/), [Hetzner API](https://docs.hetzner.cloud/reference/cloud), [UpCloud Account API](https://developers.upcloud.com/1.3/3-accounts/) dan [Telegram Bot API](https://core.telegram.org/bots/api).
