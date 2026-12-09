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

<!-- coderabbit-ai-generated-section:v1:22fae7218db3dc675f767ccd43c66323f88c0367d5ea3d95f44f364584d49d21 -->

1. Gunakan **Node.js 24** di Pterodactyl. Jalankan bot seperti biasa dan masuk dengan akun Telegram yang sudah berperan **Admin** atau **Owner**. Untuk instalasi bot yang benar-benar baru, token Telegram dan Owner pertama tetap dibutuhkan agar bot bisa mulai dan mengenali siapa yang berwenang.
2. Di chat pribadi bot, buka **Panel Admin → Settings → API, Token & Cloud**. Untuk instalasi cloud baru, bot menyiapkan kunci enkripsi secara otomatis. Tidak perlu menjalankan perintah OpenSSL, mengisi kunci, atau mengedit `settings.js` untuk menambahkan akun cloud.
3. Pilih **Tambah Akun API**, pilih provider, beri nama akun, lalu kirim token dan konfirmasi setelah lolos uji koneksi. Untuk Cloudflare gunakan token pengguna dengan akses Zone Read dan DNS Edit untuk zone terkait. Jika pesan token masih terlihat, hapus dari kedua sisi dan cabut token bila sudah dibagikan.
4. Untuk mengganti atau menonaktifkan token, buka **Kelola Akun & Token** dan pilih akun. Untuk Civo dan Linode, token pengganti harus berasal dari akun cloud yang sama. Untuk akun berbeda, gunakan **Tambah Akun API**.
5. Simpan database dan kunci pada penyimpanan persisten. Lokasi default kunci otomatis: `database/enterprise-cloud.sqlite.key`. Simpan backup kunci terpisah. Instalasi lama tetap memakai kunci yang sudah dipakai; jika kunci hilang, pulihkan pasangan database dan kunci dari backup. Jika ada rotasi kunci sebelumnya, pertahankan pula kunci lama yang masih dibutuhkan untuk membaca data.

### Membuat layanan sebagai admin

Di **API, Token & Cloud → Buat layanan admin · Rp0**, pilih VPS Civo, RDP Linux, instalasi Windows, atau Game Panel. Bot tidak memotong saldo atau menerbitkan invoice. Provider cloud tetap dapat menagih server. RDP Linux berjalan langsung di VPS; instalasi Windows memerlukan VPS milik sendiri yang lolos pengecekan KVM.

Akun **Linode / Akamai** yang tersimpan langsung tersedia di **Buat VPS Linode**. Gunakan **Batas Biaya Linode** untuk membatasi perkiraan biaya bulanan per VPS termasuk backup.

### Mengatur penjualan dari bot

Buka **API, Token & Cloud → Penjualan Cloud**. Owner dapat menambahkan atau mengganti kunci QRIS ApexID setelah bot menguji koneksi. Kunci ini digunakan untuk Cloud Store; pembayaran lama di luar Cloud Store tetap memakai konfigurasi gateway lama. Selesaikan invoice aktif atau kasus pembayaran yang masih diperiksa sebelum mengganti kunci.

Setelah transaksi uji resmi berhasil, Admin atau Owner dapat mengaktifkan penjualan VPS dan RDP Linux dari menu yang sama. Jeda penjualan menghentikan invoice baru; pelanggan yang sudah membayar masih dapat memproses pesanan. Konfigurasi gateway terdahulu tetap menjadi bawaan sampai ada pengaturan dari Telegram.

## Menyiapkan penjualan Civo

- Tambahkan akun Civo dan baca **Inventaris**. Pilih ID network/firewall per region. Review isolasi antarpelanggan dan izin akses SSH sebelum membuka katalog publik.
- Isi **Harga VPS** per akun, region dan ukuran. `monthlyUsd` adalah biaya paket bulanan yang sudah memasukkan biaya publik IPv4 dan bandwidth yang berlaku. Isi `fx`, margin, biaya operasional per 30 hari, penyesuaian region dan minimum rupiah. `promo: 0` menonaktifkan promo. Promo positif dapat menurunkan harga di bawah modal; harga tetap dibatasi minimum produk Rp5.000. Tier menaikkan harga secara default; `multiplier` mengatur pengali per paket bila diisi.
- Uji pembayaran melalui gateway sebelum membuka penjualan publik. Bot mencocokkan referensi invoice, status terautentikasi, dan nominal bayar. Respons yang tidak cocok masuk `payment_review` dan tidak memicu provisioning.
- Pelanggan melihat konfigurasi dan harga, membayar QRIS, lalu menekan konfirmasi provisioning. Penjualan memakai akun, region, image, ukuran dan network yang sama seperti penawaran akhir. Bot membaca ulang kapasitas sebelum memanggil Civo.
- Bila stok berubah sebelum pembuatan, pelanggan dapat menyetujui konfigurasi lain dengan harga yang sama. Refund yang diproses melalui penyedia pembayaran dapat dicatat di Telegram dengan referensi unik. Pencatatan ini tidak memindahkan dana.
- Jika create tidak pasti, jangan kirim create kedua. Setelah dua menit, admin bisa menjalankan **Rekonsiliasi Civo**; sistem mencari pasangan hostname dan tag unik pada akun/region yang sama. Jika tidak ada kecocokan tunggal, lock tetap aktif. Cocokkan status di Civo sebelum penanganan manual.
- Masa layanan ditampilkan dari tanggal pembayaran. Penghentian, perpanjangan penagihan dan penutupan otomatis pada akhir durasi masih perlu kebijakan operasional. Replacement mencatat ID lama dan baru serta mempertahankan VPS lama.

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
