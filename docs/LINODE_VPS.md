<!-- coderabbit-ai-generated:v1 -->

# APXID: Buat VPS Linode

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c3edff5adb1e28a5345d4d9c651109bcbe65b3bedf5f4c8b82c8d4dd64b7f3f0 -->

## Konfigurasi

Di `settings.js` pada server bot, cari bagian **Linode VPS**. Isi `linodeToken` dengan Personal Access Token Linode. Jika sudah memakai `LINODE_TOKEN` dari environment, pengaturan bawaan tetap membacanya.

Token perlu scope **Linodes: Read/Write** dan **Account: Read Only**. Penggunanya juga perlu izin membuat Linode dan membaca akun, pengaturan, serta ketersediaan layanan. Simpan token yang sebenarnya hanya di server bot; jangan commit ke GitHub.

Opsional: isi `linodeMaxMonthlyUsd` atau `LINODE_MAX_MONTHLY_USD` untuk membatasi estimasi harga bulanan per VPS, termasuk backup. Kosong berarti tanpa batas tambahan dari bot.

Restart bot. Di chat pribadi, admin atau owner bisa ketuk **🔥 Buat VPS Linode** dari menu utama atau Panel Admin, atau kirim `/createvps`.

## Cara pakai

1. Pilih region core yang mengizinkan layanan Linodes untuk akun, lalu pilih paket yang masih tersedia di region. RAM, vCPU, disk, dan transfer mengikuti paket.
2. Pilih image OS publik. Bot menyaring image usang dan image yang tidak cocok dengan region atau disk.
3. Periksa biaya per jam dan per bulan, dengan atau tanpa backup. Pengaturan backup wajib dari akun tetap berlaku. Saldo tagihan dan perkiraan biaya yang belum ditagih berasal dari Linode; keduanya bukan dana yang tersedia. Batas biaya opsional berlaku per VPS dan tidak menghitung seluruh pengeluaran akun.
4. Konfirmasi untuk mengirim satu permintaan berbayar. Linode memutuskan kuota, kapasitas, dan kelayakan pembayaran akhir. Setelah diterima, VPS bisa masih dalam status provisioning.
5. Bot membuat password acak untuk akun `root` dan mengirimkannya sekali dalam pesan pribadi dengan proteksi penerusan. Public key dan input password manual tidak diperlukan. Simpan password di pengelola kata sandi; bot tidak menyimpannya dalam database atau log.
6. Jika password tidak terkirim, reset password root lewat Cloud Manager. Jika hasil pembuatan tidak diketahui, cari nama VPS yang ditampilkan sebelum mencoba lagi.

<!-- /coderabbit-ai-generated:v1 -->

Tombol **🎨 Ganti Warna** di menu awal mengganti gaya tombol pada klien Telegram yang mendukungnya. Klien lama tetap menampilkan tombol dengan gaya bawaan.

Referensi: [Akamai Linode API](https://techdocs.akamai.com/linode-api/reference/get-started), [Create a Linode](https://techdocs.akamai.com/linode-api/reference/post-linode-instance), [API akun](https://techdocs.akamai.com/linode-api/reference/get-account), dan [Telegram InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton).
