<!-- coderabbit-ai-generated:v1 -->

# APXID Cloud Store: struk bergambar dan fitur toko

## Struk pembelian

- Bot mengirim struk PNG ke chat pribadi pemilik pesanan setelah pembayaran tercatat lunas. QRIS sebelum pembayaran tetap tampil sebagai invoice.
- Struk berisi ID pesanan, produk, tanggal WIB, metode pembayaran, subtotal, biaya dan total. Kredensial produk, token, data akses VPS, dan informasi pelanggan tidak dimasukkan ke gambar.
- Untuk VPS V2, bot mencatat antrean struk dalam transaksi verifikasi pembayaran. Jika pengiriman gagal sementara, scheduler mencoba lagi. Pemilik dapat mengirim ulang dari **Layanan Saya → Pesanan → Unduh struk**.
- Pembelian katalog, Premium, Game Panel, dan instalasi Windows melalui alur lama juga memicu pengiriman struk saat pembayaran dicatat. Deposit wallet bukan pembelian produk.
- Struk membuktikan pembayaran tercatat pada tanggal tersebut. Status provisioning, layanan, atau refund dapat diperiksa dari pesanan.

## Sepuluh fitur toko

1. Cari VPS berdasarkan region, OS, nama paket, atau spesifikasi.
2. Urutkan penawaran berdasarkan harga, RAM, atau CPU.
3. Simpan hingga 20 konfigurasi favorit. Bot membaca kembali harga dan stok saat favorit dibuka.
4. Bandingkan hingga tiga konfigurasi dari hasil pencarian.
5. Filter riwayat VPS menurut status pembayaran atau kebutuhan tindakan.
6. Cari pesanan VPS dengan ID lengkap, hanya untuk pemiliknya.
7. Lihat proses pesanan dari pembuatan invoice hingga VPS tercatat.
8. Lihat masa aktif dan terima pengingat dalam tiga hari terakhir. Perpanjangan tetap melalui support.
9. Lihat ringkasan penjualan dan refund V2 untuk pesanan yang dibuat dalam 7 atau 30 hari terakhir.
10. Ekspor hingga 5.000 pesanan terbaru dalam periode yang dipilih ke CSV khusus admin. Ekspor mengecualikan kontak pelanggan dan kredensial.

## Foto produk

Enam kartu bawaan mencakup SUBSLOW, MEDIUM, ULTRA, Game Panel, Cloud Services, dan Domain & DNS. Admin tetap dapat mengganti kartu di **API & Cloud Management → Foto Produk**. Jika mengubah desain bawaan, jalankan `node scripts/render-cloud-cards.js` dari repositori.

Lihat [panduan utama Enterprise Cloud V2](ENTERPRISE_CLOUD_V2.md) untuk konfigurasi akun, aktivasi QRIS, dan batas integrasi produksi.
