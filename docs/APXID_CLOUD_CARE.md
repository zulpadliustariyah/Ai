<!-- coderabbit-ai-generated:v1 -->

# APXID: pusat bantuan dan layanan VPS

Fitur ini menggunakan database SQLite APXID V2 yang sama. Bot menambahkan tabel baru saat pertama kali membuka database; pesanan, pembayaran, serta struk lama tetap terbaca. Gunakan Node.js 24 dan konfigurasi V2 pada [panduan utama](ENTERPRISE_CLOUD_V2.md).

| Fitur | Lokasi dan cara pakai |
| --- | --- |
| 1. Tiket berkategori | **Cloud Store → Pusat Bantuan → Buat tiket**. Untuk menautkan pesanan, pilih **Bantuan pesanan** dari detail pesanan milik sendiri. |
| 2. Percakapan dua arah | Pelanggan dan petugas yang menangani tiket dapat saling membalas. Isi pesan terenkripsi di penyimpanan. Notifikasi Telegram hanya memuat petunjuk untuk membuka tiket, tanpa menyalin isi balasan. |
| 3. Antrean dan penugasan admin | **API & Cloud Management → Antrean Bantuan**. Petugas bisa mengambil atau melepas penugasan, dan menelusuri tiket tanpa petugas, milik sendiri, terbuka, atau ditutup. |
| 4. Tutup dan buka kembali | Pelanggan atau petugas yang menangani dapat menutup tiket. Tiket dapat dibuka kembali selama tujuh hari dan kembali ke antrean. |
| 5. Penilaian bantuan | Pelanggan dapat memberi penilaian 1–5 sekali untuk setiap tiket setelah ditutup. Rata-rata muncul pada antrean admin. |
| 6. Pengumuman terjadwal | Admin dapat menulis, menjadwalkan, dan menarik pengumuman dari **Kelola Pengumuman**. Pelanggan membacanya dari **Cloud Store → Pengumuman**. Hanya pengumuman yang sedang tayang terlihat pelanggan. |
| 7. Nama VPS pribadi | Di **Kelola VPS → Ubah nama VPS**, beri nama yang mudah dicari. Nama hanya tampil di Telegram; hostname provider tetap sama. |
| 8. Profil VPS TXT | **Kelola VPS → Unduh profil VPS** mengirim spesifikasi, wilayah, hostname, IP publik, dan status provider ke pemilik. Profil tidak memuat kata sandi atau token. |
| 9. Pemberitahuan VPS siap | Setelah pembuatan atau replacement baru, bot memeriksa status VPS paling lama 24 jam. Pemberitahuan dikirim setelah Civo melaporkan VPS aktif dan IP publik tersedia. |
| 10. Pilihan notifikasi | **Cloud Store → Notifikasi Saya** mengatur pembaruan tiket, VPS siap, dan masa aktif secara terpisah. Pilihan ini tidak memengaruhi struk pembayaran. |

Tampilan lokal dan alur Telegram diuji dengan pelanggan, pesanan, dan petugas contoh. Pengiriman notifikasi ke akun Telegram produksi dan pemeriksaan VPS aktif pada akun Civo sungguhan masih memerlukan kredensial yang berwenang.
