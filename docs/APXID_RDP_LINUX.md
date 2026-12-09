<!-- coderabbit-ai-generated:v1 -->

# APXID Desktop RDP Linux

**RDP adalah protokol desktop jarak jauh.** Paket APXID ini memakai Ubuntu 24.04 dan Xfce dengan xrdp/Xorg. Desktop berjalan langsung di dalam VPS sehingga tidak membutuhkan KVM bersarang. Jasa lama Windows-in-Docker tetap memerlukan KVM dan tidak diubah.

## Penjualan

1. Dari Telegram pilih **Cloud Store → Desktop RDP Linux**, lalu tier, durasi, region, image, dan ukuran.
2. Kirim satu public key SSH Ed25519. Buat kunci dengan `ssh-keygen -t ed25519` di komputer sendiri, lalu salin file `.pub`. Private key tetap di perangkat.
3. Konfirmasi hostname, harga dan biaya QRIS. Setelah pembayaran terverifikasi, buka pesanan dan konfirmasi provisioning. Struk tetap dikirim melalui bot.
4. Tunggu status **Desktop RDP Linux siap**. Status VPS dari Civo saja belum cukup. Bot memeriksa host SSH yang sesuai, listener xrdp lokal, negosiasi RDP, dan handshake TLS sebelum memberikan sandi awal.
5. Buka **Akses Desktop RDP** untuk melihat perintah terowongan dan fingerprint. Setelah SSH terhubung, buka klien Remote Desktop ke `127.0.0.1:13389`, pilih **Xorg** jika diminta, lalu masukkan nama pengguna `apxrdp` dan sandi awal. Sandi hanya dikirim melalui chat pribadi dengan perlindungan penerusan.

## Konfigurasi admin

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:9005c2504623079ee3b2ad8af38b54efb0b5bc88adb40460eb85a90ee2c1e82b -->

- Gunakan runtime bot dengan Node.js 24 dan OpenSSL untuk pemasangan desktop internal. Untuk akun dan token, buka **Panel Admin → Settings → API, Token & Cloud**. Setelah satu transaksi uji resmi berhasil, buka **Penjualan Cloud** untuk mengaktifkan VPS dan RDP Linux.

<!-- /coderabbit-ai-generated:v1 -->
- Siapkan image **Ubuntu 24.04 amd64 yang bersih** dan masih tersedia di Civo. Pakai minimal 2 vCPU, 4 GB RAM, 25 GB disk. VPS harus bisa mengambil paket Ubuntu dan bot serta pembeli perlu bisa menjangkau SSH TCP/22. Port TCP/3389 tidak diperlukan di firewall publik: xrdp hanya mendengar di loopback.
- Pada **API & Cloud Management → Harga VPS**, lengkapi aturan paket biasa dengan `rdpImage` (ID image Civo dari Inventaris) dan `rdpSurcharge` (tambahan Rp setiap 30 hari; harus diisi, boleh 0). Paket VPS biasa tetap tersedia. Produk ini memasang desktop pada VPS baru, bukan melakukan perubahan otomatis pada VPS lama milik pelanggan.
- Jika pemasangan belum lolos setelah 90 menit, bot menampilkan status perlu pemeriksaan. Setelah memperbaiki jaringan atau kondisi instance, admin dapat memilih **Pesanan VPS → Periksa ulang akses RDP**. Langkah ini hanya memeriksa VPS yang sama. Jangan buat VPS kedua ketika respons pembuatan Civo belum pasti; gunakan alur rekonsiliasi yang ada.
- Sandi desktop acak disimpan terenkripsi hingga terkirim. Bootstrap mengirim hash sandi, bukan sandi teks biasa, ke Civo; kunci SSH untuk pemeriksaan hanya dapat menjalankan perintah kesehatan yang tetap. Desktop berjalan dengan akun tanpa sudo. Untuk kegagalan yang memerlukan pemulihan, gunakan akses administrasi Civo yang sah.

## Referensi resmi

- [Civo Instances API](https://www.civo.com/api/instances): script inisialisasi instance.
- [xrdp](https://github.com/neutrinolabs/xrdp): akses desktop Linux melalui RDP, xorgxrdp, dan TLS.
- [OpenSSH sshd](https://man.openbsd.org/sshd): pembatasan public key dan tujuan port forwarding.
- [Windows-in-Docker](https://github.com/dockur/windows#requirements-%EF%B8%8F): persyaratan KVM untuk jalur Windows lama.
