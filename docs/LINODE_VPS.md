<!-- coderabbit-ai-generated:v1 -->

# APXID: Buat VPS Linode

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c3edff5adb1e28a5345d4d9c651109bcbe65b3bedf5f4c8b82c8d4dd64b7f3f0 -->

## Konfigurasi

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:96f61b7fab57c87e274b4857347b301874ea2ffc4bde54ed4cca84c4de001e0d -->

Di chat pribadi, buka **Panel Admin → Settings → API, Token & Cloud → Tambah Akun API**, pilih **Linode / Akamai**, lalu masukkan Personal Access Token. Gunakan izin **Linodes: Read/Write** dan **Account: Read Only**. Setelah token lolos uji koneksi, konfirmasi penyimpanan. Token disimpan terenkripsi.

Untuk membatasi biaya satu VPS termasuk backup, gunakan **Batas Biaya Linode** di menu cloud. Perubahan akun, token, atau batas biaya membatalkan konfirmasi yang sudah terbuka.

Pilih akun saat membuka **🔥 Buat VPS Linode** atau kirim `/createvps`. Akun lama dari konfigurasi server tetap tersedia jika sudah pernah diatur.

<!-- /coderabbit-ai-generated:v1 -->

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
