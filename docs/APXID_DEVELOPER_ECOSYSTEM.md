<!-- coderabbit-ai-generated:v1 -->

# APXID Developer Ecosystem

## Mulai

1. Buka Developer Portal pada origin HTTPS yang dikonfigurasi operator. Jalankan **/devportal** di chat pribadi bot APXID.
2. Tukar kode sekali pakai yang berlaku lima menit. Identitas dan peran berasal dari Telegram.
3. Buat project di **Project & API Keys** dan pilih environment. Terbitkan key dengan scope minimum dan simpan secret saat pertama muncul.
4. Coba **Dokumentasi & Explorer** dengan sesi sendiri, atau unduh satu dari 10 starter ZIP. Project Builder menyediakan contoh cURL, Node.js, Python, PHP, Go, dan Java.
5. Gunakan **Usage & Security** untuk melihat aktivitas, latensi P95, error, dan sesi. Rotasi key apabila perlu. Key lama langsung berhenti berlaku.

```bash
curl --fail-with-body "https://apxid.example.com/api/v1/users/me" -H "Authorization: Bearer ${APXID_API_KEY}"
```

Key contoh memerlukan scope `account:read`. Operasi transaksi atau perubahan provider memerlukan key project Production atau sesi web yang sah. Project Development dan Testing bukan akun cloud tiruan; semua operasi yang diizinkan membaca data APXID yang sama.

## Kontrak dan keamanan

- Unduh **/openapi.json** atau **/openapi.yaml**. Marketplace menunjukkan seluruh 100 kontrak utama beserta endpoint tambahan, status, scope, validasi, dan batas penggunaan.
- Operasi aktif mempunyai handler nyata. Backend yang belum siap dapat mengembalikan HTTP 503. Operasi planned mengembalikan 501 tanpa perubahan.
- Respons sukses memakai `{ "data": ..., "requestId": "..." }`. Error memakai `{ "error": { "code": "...", "message": "...", "requestId": "..." } }`. HTTP 429 menyertakan `Retry-After`.
- Kirim **Idempotency-Key** unik pada transaksi. Gunakan kembali key yang sama hanya untuk permintaan identik. Jika hasil upstream belum pasti, periksa status sebelum mengirim operasi baru.
- **Free Developer** Rp0. Batas awal: 60 request/menit per key, 120 per pengguna, 5.000 per project/hari. Owner dapat mengubah kuota. Starter, Professional dan Enterprise masih planned; belum ada aktivasi atau tagihan.
- `POST /api/v1/vps` mengantrekan pembelian dari Saldo Bot. Kirim penawaran Civo yang cocok beserta `expectedAmount`, hostname, dan public key Ed25519 jika memilih RDP. HTTP 202 berarti permintaan dicatat. Cek `/api/v1/developer/jobs/{id}` untuk melihat hasil. Bot memeriksa ulang harga dan stok sebelum mendebit; pengulangan worker memakai referensi yang sama.
- Grant DNS REST hanya untuk zona Cloudflare bersama yang disetujui Owner. Grant mencakup perubahan seluruh zona, jadi gunakan zona terpisah per tenant jika tersedia. Token SSH, panel, payment, dan provider tidak dikirim lewat REST.
- Admin web dapat mencari pengguna, mengelola proyek dan API key, mengubah kuota, memeriksa serta mengaktifkan akun provider, dan melihat tagihan/audit. Penangguhan pengguna biasa dari portal juga berlaku di Telegram. Pengelolaan role, token provider dan penyelesaian penarikan dana tetap melalui alur Telegram yang sudah ada.
- Penerbitan QRIS baru dari REST, top up lewat REST, pembelian subdomain, restore backup, rebuild VPS, metrik VPS historis, OAuth2, dan billing paket API masih planned. Pterodactyl live memerlukan API key panel sesuai fungsi yang digunakan.

## Webhook

Operator menetapkan origin HTTPS yang disetujui via `APX_WEBHOOK_ORIGINS`. Receiver hanya menerima ID event, jenis, ID resource dan waktu. Dispatcher memblokir redirect, memeriksa semua hasil resolusi IPv4, lalu menggunakan alamat yang lolos untuk TLS. IPv6-only webhooks belum didukung. Portal mencatat percobaan dan status pengiriman; percobaan gagal dijadwalkan ulang hingga lima kali jika layak.

Verifikasi `X-APXID-Signature: t=<unix>,v1=<hex>` dengan HMAC-SHA256 atas `t + "." + raw_body`. Gunakan pembanding waktu tetap, batas selisih waktu lima menit, dan deduplikasi berdasarkan event ID. Simpan signing secret yang diperlihatkan sekali saat pembuatan. Jangkauan event tertera di Marketplace; event backup selesai, perpanjangan langganan, dan status live belum diterbitkan.

## Penyimpanan dan audit

Identitas, wallet dan server panel memakai database bot. Cloud SQLite memegang inventaris, pesanan, invoice dan support. `developer.sqlite` memegang sesi, digest API key, project, log, kuota, grant, job dan webhook. Request metadata menyimpan operasi, status, pengguna/project, waktu dan Request ID selama 32 hari. Header Authorization dan isi request tidak dicatat. Lihat [panduan deployment](APXID_DEPLOYMENT.md) untuk volume dan backup kunci.
