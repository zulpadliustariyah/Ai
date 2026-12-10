<!-- coderabbit-ai-generated:v1 -->

# Audit APXID untuk portal dan deployment

Baseline: `d14ee30e0872545597bb35acebb950d499fb0857`. Sudah terdapat Telegraf, JSON legacy, SQLite Cloud, scheduler QRIS/warranty, adapter Civo/Cloudflare, dan integrasi Pterodactyl. Belum ada HTTP listener, database sesi web, atau dashboard yang berjalan terpisah.

| Kontrak | Sumber yang digunakan | Perlu tahap berikutnya |
| --- | --- | --- |
| Pengguna, wallet, audit | Database bot, role Telegram dan SQLite developer | Rotasi role staf dari web, kebijakan penghapusan akun |
| VPS, DNS, invoice dan support | SQLite Cloud, adapter Civo/Cloudflare, bisnis checkout serta care yang sama | Top up dari REST, jual subdomain, telemetry VPS |
| Pterodactyl dan backup | Data kepemilikan server bot dan adapter panel yang ada | Restore dan lifecyle penuh server panel |
| Project/key, klasifikasi API dan UX | SQLite developer, REST/OpenAPI, virtualisasi gateway web | OAuth2, team, paket API berbayar |
| Deployment | Entry point web/bot, supervisor, Compose, contoh proxy dan DNS TXT | Otomasi GitHub, pengerjaan host dan manajemen Cloudflare Tunnel |

Portal tidak memotong saldo langsung. Permintaan wallet dicatat di antrean SQLite dan diproses menggunakan writer yang sama dengan Telegram. Secret API key disimpan sebagai digest; signing secret webhook dienkripsi. Endpoint publik tidak memerlukan token global.

Baca [panduan penggunaan](APXID_DEVELOPER_ECOSYSTEM.md) dan [panduan deployment](APXID_DEPLOYMENT.md).
