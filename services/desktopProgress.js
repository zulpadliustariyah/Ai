'use strict';

const { png, text } = require('./receipts');

const tracks = {
  windows: {
    choose: ['Pilih edisi Windows', 'Pilih Windows asli untuk VPS yang mendukung KVM.'],
    precheck: ['Memeriksa VPS', 'Memeriksa KVM, RAM, penyimpanan dan port sebelum pembayaran.'],
    compatible: ['VPS lolos pengecekan', 'Periksa pilihan dan biaya sebelum melanjutkan.'],
    incompatible: ['VPS belum kompatibel', 'Pengecekan gagal. Belum ada biaya yang ditagih.'],
    queued: ['Pembayaran diterima', 'Pemasangan Windows sedang disiapkan.'],
    staff_queued: ['Instalasi admin disetujui', 'Pemasangan disiapkan. Tidak ada saldo yang dipotong.'],
    connect: ['Menghubungkan SSH', 'Menghubungkan bot ke VPS untuk pemasangan.'],
    virtual: ['Memeriksa KVM', 'Memastikan kembali akses virtualisasi sebelum instalasi.'],
    docker: ['Menyiapkan Docker', 'Memastikan runtime dan port dapat digunakan.'],
    ports: ['Memeriksa port', 'Memastikan port konsol dan RDP tersedia pada VPS.'],
    image: ['Mengunduh image Docker', 'Mengambil image pemasang Windows.'],
    launch: ['Menjalankan pemasang', 'Menjalankan dan memeriksa kestabilan container.'],
    boot: ['Pemasang Windows berjalan', 'Pantau layar Windows di konsol langsung. RDP belum diverifikasi siap.'],
    failed: ['Instalasi gagal', 'Buka status pesanan untuk bantuan.'],
    refunded: ['Instalasi gagal', 'Pengembalian dana ke saldo sudah tercatat.'],
  },
  linux: {
    payment: ['Menunggu pembayaran', 'Desktop disiapkan setelah pembayaran terverifikasi.'],
    provision: ['Menyiapkan VPS', 'Membuat VPS Ubuntu untuk desktop Xfce.'],
    guest: ['Memeriksa desktop', 'Menunggu pemasangan xrdp dan verifikasi SSH serta TLS.'],
    ready: ['Desktop siap', 'Verifikasi koneksi RDP lulus. Buka petunjuk akses.'],
    review: ['Perlu pemeriksaan', 'Desktop belum lolos pemeriksaan. Buka bantuan pesanan.'],
  },
};
const milestones = {
  windows: [['connect','SSH'],['virtual','KVM'],['docker','DOCKER'],['image','IMAGE'],['launch','START'],['boot','KONSOL']],
  linux: [['payment','PESAN'],['provision','VPS'],['guest','XRDP'],['ready','SIAP']],
};
const aliases = { precheck: 'virtual', compatible: 'virtual', ports: 'docker' };
const completed = new Set(['boot', 'ready', 'compatible']);
const bad = new Set(['incompatible', 'failed', 'refunded', 'review']);
const cache = new Map();

function stageInfo(kind, stage, edition = '') {
  const states = tracks[kind];
  if (!states || !Object.hasOwn(states, stage)) throw new Error('Invalid desktop progress stage');
  const [headline, summary] = states[stage];
  const product = kind === 'windows' ? 'WINDOWS / APXID' : 'RDP LINUX / APXID';
  const label = typeof edition === 'string' ? edition.slice(0, 48) : '';
  return { product, headline, summary, label };
}

function renderProgress(kind, stage, edition) {
  const { product, headline, summary, label } = stageInfo(kind, stage, edition);
  const cacheKey = JSON.stringify([kind, stage, label]);
  const saved = cache.get(cacheKey);
  if (saved) return saved;
  const accent = bad.has(stage) ? '#ffabb0' : kind === 'windows' ? '#89c7ff' : '#a8efbd';
  const steps = milestones[kind];
  const index = bad.has(stage) ? -1 : steps.findIndex(([id]) => id === (aliases[stage] || stage));
  const width = 1016 / steps.length;
  const track = steps.map(([, name], i) => {
    const left = 92 + i * width;
    const on = i <= index;
    return `<rect x="${left}" y="521" width="${width - 14}" height="8" rx="4" fill="${on ? accent : '#364c65'}"/>
    ${text(left + 3, 564, name, { size: 18, bold: true, color: on ? accent : '#8399ae' })}`;
  }).join('');
  const picture = png(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="640">
<defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#101d33"/><stop offset="1" stop-color="#0b111f"/></linearGradient>
<pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0 H0 V40" fill="none" stroke="#9abbdc" stroke-opacity=".08"/></pattern></defs>
<rect width="1200" height="640" fill="url(#bg)"/><rect width="1200" height="640" fill="url(#grid)"/>
<rect x="34" y="34" width="1132" height="572" rx="36" fill="none" stroke="#6c88aa" stroke-opacity=".6"/>
<rect x="92" y="84" width="49" height="49" rx="12" fill="${accent}"/><path d="M104 99h24v14h-24z M109 118h14" fill="none" stroke="#102338" stroke-width="3"/>
${text(164, 113, product, { size: 23, bold: true, color: accent })}
${text(92, 198, label || 'PROSES PEMASANGAN', { size: 22, color: '#a4b9d1' })}
${text(88, 282, headline, { size: 54, bold: true })}
${text(92, 342, summary, { size: 23, color: '#bfd2e7' })}
<rect x="92" y="382" width="326" height="42" rx="21" fill="#253748"/>
${text(112, 410, bad.has(stage) ? 'PERLU TINDAKAN' : completed.has(stage) ? 'TAHAP TERKONFIRMASI' : 'STATUS SAAT INI', { size: 18, color: accent, bold: true })}
<rect x="968" y="82" width="140" height="93" rx="12" fill="none" stroke="${accent}" stroke-width="2"/><path d="M995 118l16 14-16 14 M1029 146h46" fill="none" stroke="${accent}" stroke-width="4" stroke-linecap="round"/>
${track}</svg>`);
  if (cache.size >= 48) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, picture);
  return picture;
}

function progressSender(telegram, chat, kind, edition) {
  let current = null;
  return async (stage, { detail = '', reply_markup } = {}) => {
    if (!telegram) return false;
    const { headline, summary, label } = stageInfo(kind, stage, edition);
    const body = [headline, label, summary, detail].filter(Boolean).join('\n\n');
    const options = { protect_content: true, ...(reply_markup && { reply_markup }) };
    try {
      const media = { source: renderProgress(kind, stage, edition), filename: `apxid-${kind}-${stage}.png` };
      if (current?.photo && telegram.editMessageMedia) {
        await telegram.editMessageMedia(chat, current.id, undefined, { type: 'photo', media, caption: body.slice(0, 1000) },
          reply_markup ? { reply_markup } : {});
        return true;
      }
      if (telegram.sendPhoto) {
        const result = await telegram.sendPhoto(chat, media, { ...options, caption: body.slice(0, 1000) });
        if (result?.message_id) current = { id: result.message_id, photo: true };
        return true;
      }
    } catch (err) {
      if (err?.description?.includes('message is not modified')) return true;
    }
    try {
      if (current && !current.photo && telegram.editMessageText) {
        await telegram.editMessageText(chat, current.id, undefined, body.slice(0, 4000), reply_markup ? { reply_markup } : {});
        return true;
      }
      const result = await telegram.sendMessage(chat, body.slice(0, 4000), options);
      if (result?.message_id) current = { id: result.message_id, photo: false };
      return true;
    } catch { return false; /* UI delivery cannot block a paid job. */ }
  };
}

module.exports = { stageInfo, renderProgress, progressSender };
