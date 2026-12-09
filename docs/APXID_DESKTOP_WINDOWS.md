<!-- coderabbit-ai-generated:v1 -->

# APXID Desktop & RDP

Buka **Cloud Store → Desktop & RDP**. Pilih **Desktop Windows Asli** untuk Windows pada VPS sendiri, atau **RDP Linux** untuk Ubuntu/Xfce yang tidak memerlukan KVM bersarang.

## Desktop Windows Asli

1. Pilih Windows 10/11, Windows Server, atau edisi lama. Edisi yang dipilih menentukan nilai `VERSION` untuk pemasang Dockur. Edisi lama sebaiknya digunakan pada lingkungan terisolasi.
2. Masukkan RAM, CPU, disk, data login Windows, port dan data SSH VPS sendiri. Ketik `default` pada langkah akun bila ingin sandi acak. Gunakan VPS Linux yang memang diotorisasi untuk Anda kelola.
3. Bot mengecek KVM, kapasitas, dan port sebelum pembayaran. Jalur konsol privat membutuhkan Docker Engine 28 atau lebih baru. Jika Docker lama sudah terpasang, bot meminta pembaruan sebelum bayar.
4. Setelah saldo atau QRIS terverifikasi, bot menampilkan kartu tahap nyata: koneksi SSH, KVM, Docker dan port, unduh image, jalankan container, dan pemeriksaan awal. Status dapat dibuka lagi lewat **Instalasi Windows Saya**.
5. Saat container stabil, status menjadi **Pemasang Windows berjalan**. Core Windows masih bisa sedang mengunduh, menginstal, atau boot. Ikuti perintah terowongan yang diberikan bot dan buka konsol langsung di `http://127.0.0.1:18006` pada komputer Anda; layar konsol memperlihatkan proses Windows yang sesungguhnya. Setelah guest selesai, sambungkan klien RDP ke `127.0.0.1:13389`.
6. Sandi awal Windows dikirim dalam pesan pribadi terpisah. Untuk jalur ini, data login dihentikan dari sesi saat checkout dan disimpan terenkripsi sampai pekerjaan dimulai. `WINDOWS_CREDENTIAL_KEY` opsional: isi dengan 64 karakter heksadesimal dari secret manager. Jika tidak diatur, bot membuat kunci lokal dengan akses 0600 di direktori database; folder tersebut harus persisten.

Kartu kemajuan mengikuti event pemasang. Foto diperbarui pada pesan yang sama bila Telegram menerima penggantian media; bot memakai teks jika pengiriman gambar gagal. Kartu tahap terakhir tidak menyatakan Windows atau RDP guest siap. Jalur installer lama memiliki pengaturan aksesnya sendiri; tombol **Desktop Windows Asli** membuka jalur yang mengikat konsol dan RDP ke loopback.

## RDP Linux

Desktop yang baru dibuat memakai satu taskbar penuh di bawah dengan menu aplikasi, daftar jendela, area notifikasi dan jam. Tata letak bisa diubah dari pengaturan panel Xfce. Xfce tetap desktop Linux: memilih edisi Windows atau menjalankan aplikasi Windows secara native tersedia pada sistem Windows. Lihat [panduan checkout RDP Linux](APXID_RDP_LINUX.md).

## Referensi

- [Dockur Windows: edisi, persyaratan, dan konsol web](https://github.com/dockur/windows)
- [Docker: publikasi port dan batasan loopback pada versi lama](https://docs.docker.com/engine/network/port-publishing/)
- [xrdp: desktop Linux melalui klien RDP](https://github.com/neutrinolabs/xrdp)
- [Telegram Bot API: editMessageMedia](https://core.telegram.org/bots/api#editmessagemedia)

## Status pengujian

Pemilihan versi, pemetaan jalur KVM, progress gambar, dan unggahan Telegram diuji dengan fixture. Taskbar bawah diverifikasi pada sesi Xfce di Ubuntu 24.04 tanpa KVM. Boot dan instalasi Windows penuh belum diuji karena sandbox tidak menyediakan KVM; uji dengan VPS KVM yang sah sebelum membuka penjualan pada lingkungan produksi.
