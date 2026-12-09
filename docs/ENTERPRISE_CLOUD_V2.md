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

1. Jalankan bot dengan **Node.js 24** untuk modul SQLite V2. Fitur lama masih dapat berjalan pada versi Node yang didukung sebelumnya jika modul V2 belum dikonfigurasi.
2. Siapkan `BOT_TOKEN` dan admin yang memang berwenang. Buat kunci acak 32 byte, misalnya dengan `openssl rand -hex 32`, dan simpan hasilnya sebagai `CLOUD_CREDENTIAL_KEY` lewat secret manager. Simpan kunci terpisah dari backup database. Jangan commit kunci.
3. Atur `CLOUD_DB_PATH` ke volume persisten bila diperlukan. Defaultnya `database/enterprise-cloud.sqlite` atau file dengan nama sama di bawah `DB_DIR`. Backup database SQLite dengan mekanisme backup SQLite atau saat bot dihentikan. Pemulihan juga memerlukan kunci yang sesuai.
4. Buka **API & Cloud Management → Tambah Akun API** di chat pribadi. Bot menguji token sebelum menyimpan. Untuk Cloudflare gunakan token pengguna dengan akses Zone Read dan DNS Edit pada zone terkait. Gunakan token berizin sesuai operasi untuk layanan lain. Jika pesan token belum terhapus, hapus dari kedua sisi dan cabut token bila sudah dibagikan.
5. Untuk mengganti token provider, gunakan **Ganti token**. `CLOUD_PREVIOUS_CREDENTIAL_KEY` dapat mempertahankan kemampuan membaca envelope dari kunci lama selama transisi; menyetel kunci baru saja tidak mengenkripsi ulang data lama. Jangan cabut kunci lama sebelum seluruh envelope yang masih dipakai telah dipindahkan atau diterbitkan ulang.

## Menyiapkan penjualan Civo

- Tambahkan akun Civo dan baca **Inventaris**. Pilih ID network/firewall per region. Review isolasi antarpelanggan dan izin akses SSH sebelum membuka katalog publik.
- Isi **Harga VPS** per akun, region dan ukuran. `monthlyUsd` adalah biaya paket bulanan yang sudah memasukkan biaya publik IPv4 dan bandwidth yang berlaku. Isi `fx`, margin, biaya operasional per 30 hari, penyesuaian region dan minimum rupiah. `promo: 0` menonaktifkan promo. Promo positif dapat menurunkan harga di bawah modal; harga tetap dibatasi minimum produk Rp5.000. Tier menaikkan harga secara default; `multiplier` mengatur pengali per paket bila diisi.
- Verifikasi kontrak gateway dengan transaksi uji resmi sebelum mengatur `CLOUD_QRIS_SALES=true`. V2 membutuhkan `APEXID_API_KEY` eksplisit dan base URL HTTPS. App mencocokkan referensi invoice, status terautentikasi dan nominal bayar dari respons status. Respons yang tidak cocok masuk `payment_review`; transaksi tidak memicu provisioning.
- Pelanggan melihat konfigurasi dan harga, membayar QRIS, lalu menekan konfirmasi provisioning. Penjualan memakai akun, region, image, ukuran dan network yang sama seperti penawaran akhir. Bot membaca ulang kapasitas sebelum memanggil Civo.
- Bila stok berubah sebelum pembuatan, pelanggan dapat menyetujui konfigurasi lain dengan harga yang sama. Refund yang diproses melalui penyedia pembayaran dapat dicatat di Telegram dengan referensi unik. Pencatatan ini tidak memindahkan dana.
- Jika create tidak pasti, jangan kirim create kedua. Setelah dua menit, admin bisa menjalankan **Rekonsiliasi Civo**; sistem mencari pasangan hostname dan tag unik pada akun/region yang sama. Jika tidak ada kecocokan tunggal, lock tetap aktif. Cocokkan status di Civo sebelum penanganan manual.
- Masa layanan ditampilkan dari tanggal pembayaran. Penghentian, perpanjangan penagihan dan penutupan otomatis pada akhir durasi masih perlu kebijakan operasional. Replacement mencatat ID lama dan baru serta mempertahankan VPS lama.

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
