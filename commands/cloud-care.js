'use strict';

const { categories, preferenceNames } = require('../services/cloud/care');

const categoriesList = Object.entries(categories);
const queues = { unassigned: 'Belum ditangani', mine: 'Tiket saya', open: 'Semua terbuka', closed: 'Ditutup' };
const ticketSteps = new Set(['ticket-create','ticket-reply','notice-compose','service-alias']);

function createCareUI({ cb, view, menu, own, set, confirm, prompt, date, now }) {
  const label = t => `#${t.id.slice(0, 8)} · ${categories[t.category]} · ${t.state === 'open' ? 'Terbuka' : 'Ditutup'}`;
  const staffBack = 'tkqueue:mine';
  const backToTicket = (id, staff) => `ticket:${id}:${staff ? 'staff' : 'mine'}`;
  const actionFor = (kind, id, staff) => `${kind}:${id}:${staff ? 'staff' : 'mine'}`;
  function stateFor(announcement) {
    if (announcement.withdrawn) return 'Ditarik';
    if (announcement.starts_at > now()) return 'Dijadwalkan';
    return announcement.ends_at > now() ? 'Sedang tayang' : 'Berakhir';
  }

  function showTicket(ctx, cloud, id, asStaff) {
    const actor = own(ctx);
    const t = cloud.care.getTicket(id, actor, asStaff);
    const replies = cloud.care.messages(id, actor, asStaff);
    const isAssigned = t.assigned_to === actor;
    const rows = [[cb('💬 Riwayat pesan', actionFor('tkhistory', id, asStaff))]];
    if (t.state === 'open' && (!asStaff || isAssigned)) {
      rows.push([cb('Balas', actionFor('tkreply', id, asStaff)), cb('Tutup tiket', actionFor('tkclose', id, asStaff))]);
    }
    if (asStaff && t.state === 'open') {
      if (!t.assigned_to || isAssigned) rows.push([cb(isAssigned ? 'Lepas penugasan' : 'Ambil tiket',
        actionFor(isAssigned ? 'tkrelease' : 'tkassign', id, true))]);
    }
    if (t.state === 'closed') {
      if (t.closed_at >= now() - 7 * 86_400_000 && (!asStaff || !t.assigned_to || isAssigned)) {
        rows.push([cb('Buka kembali', actionFor('tkreopen', id, asStaff))]);
      }
      if (!asStaff && !t.rating) rows.push([cb('⭐ Nilai bantuan', 'tkrating:' + id)]);
    }
    if (t.order_id && !asStaff) rows.push([cb('Buka pesanan terkait', 'order:' + t.order_id)]);
    rows.push([cb('Kembali ke daftar', asStaff ? staffBack : 'helpdesk')]);
    return view(ctx, '🎫 ' + label(t), [
      t.assigned_to ? (asStaff && isAssigned ? 'Ditugaskan kepada Anda.' : 'Ada petugas yang menangani tiket.') : 'Menunggu petugas.',
      `Pembaruan: ${date(t.updated_at)} · ${replies.length} pesan`,
      ...(t.order_id ? [`Pesanan terkait: #${t.order_id}`] : []),
      ...(t.rating ? [`⭐ Penilaian: ${t.rating}/5`] : []),
      ...replies.slice(-2).map(r => `${r.staff ? 'Tim APXID' : 'Pelanggan'}: ${r.text.slice(0, 550)}`),
    ], rows, { protect_content: true });
  }

  async function callback(ctx, cloud, { action, arg, id, needStaff }) {
    const actor = own(ctx);
    if (action === 'helpdesk') {
      return menu(ctx, '🎫 Pusat Bantuan', ['Buka tiket baru atau lanjutkan percakapan.'],
        cloud.care.tickets(actor, false), label, (c, t) => showTicket(c, cloud, t.id, false), 'home',
        false, [[cb('➕ Buat tiket', 'tkcreate'), { text: 'Kontak admin', callback_data: 'menu_contact' }]]);
    }
    if (action === 'tkcreate') {
      if (arg) cloud.commerce.myOrder(actor, arg);
      return menu(ctx, '➕ Buat tiket bantuan', [arg ? 'Pesanan akan ditautkan ke tiket.' : 'Pilih kategori bantuan.'],
        categoriesList, ([, name]) => name, (c, [category]) => {
          set(c, { step: 'ticket-create', category, orderId: arg });
          return prompt(c, 'Jelaskan kendala', ['Sertakan detail yang relevan (8–1.200 karakter).', 'Sandi dan token tidak diperlukan.']);
        }, 'helpdesk');
    }
    if (action === 'tkqueue') {
      needStaff();
      const queue = Object.hasOwn(queues, arg) ? arg : 'unassigned';
      const summary = cloud.care.feedback();
      return menu(ctx, '🎫 Antrean Bantuan', [
        queues[queue], summary.rated ? `Penilaian rata-rata: ${summary.average}/5 dari ${summary.rated} tiket` : 'Belum ada penilaian bantuan.',
      ], cloud.care.tickets(actor, true, queue), label, (c, t) => showTicket(c, cloud, t.id, true), 'admin', true, [
        [cb('Belum ditangani', 'tkqueue:unassigned'), cb('Tiket saya', 'tkqueue:mine')],
        [cb('Semua terbuka', 'tkqueue:open'), cb('Ditutup', 'tkqueue:closed')],
      ]);
    }

    if (['ticket','tkhistory','tkreply','tkassign','tkrelease','tkclose','tkreopen'].includes(action)) {
      const asStaff = id === 'staff';
      if (!asStaff && id !== 'mine') throw new Error('Menu tiket tidak valid.');
      if (asStaff) needStaff();
      const t = cloud.care.getTicket(arg, actor, asStaff);
      const dest = backToTicket(arg, asStaff);
      if (action === 'ticket') return showTicket(ctx, cloud, arg, asStaff);
      if (action === 'tkhistory') {
        const messages = cloud.care.messages(arg, actor, asStaff).reverse();
        return menu(ctx, '💬 Riwayat Pesan', ['Pilih pesan untuk melihat isi selengkapnya.'],
          messages, v => `${v.staff ? 'Tim APXID' : 'Pelanggan'} · ${date(v.at)}`,
          (c, v) => view(c, v.staff ? 'Pesan Tim APXID' : 'Pesan Pelanggan', [date(v.at), v.text],
            [[cb('Kembali ke tiket', dest)]], { protect_content: true }), dest, asStaff);
      }
      if (action === 'tkreply') {
        if (t.state !== 'open' || (asStaff && t.assigned_to !== actor)) throw new Error('Tiket harus terbuka dan ditangani oleh Anda.');
        set(ctx, { step: 'ticket-reply', ticketId: arg, staff: asStaff });
        return prompt(ctx, '💬 Balas tiket', ['Kirim balasan sebagai teks (2–1.200 karakter).']);
      }
      if (action === 'tkassign' || action === 'tkrelease') {
        needStaff();
        cloud.care.assign(arg, actor, true, action === 'tkrelease');
        return showTicket(ctx, cloud, arg, true);
      }
      const reopen = action === 'tkreopen';
      return confirm(ctx, reopen ? 'Buka kembali tiket?' : 'Tutup tiket?', [label(t)], c => {
        cloud.care.state(arg, actor, asStaff, reopen);
        return showTicket(c, cloud, arg, asStaff);
      }, dest, asStaff);
    }
    if (action === 'tkrating') {
      const t = cloud.care.getTicket(arg, actor, false);
      if (t.state !== 'closed' || t.rating) throw new Error('Tiket belum dapat dinilai.');
      return view(ctx, '⭐ Nilai bantuan', ['1 = tidak membantu · 5 = sangat membantu'], [
        Array.from({ length: 5 }, (_, i) => cb(String(i + 1), `tkrate:${arg}:${i + 1}`)),
      ]);
    }
    if (action === 'tkrate') {
      cloud.care.rate(arg, actor, Number(id));
      return view(ctx, 'Terima kasih!', ['Penilaian Anda telah dicatat.'], [[cb('Kembali ke tiket', backToTicket(arg, false))]]);
    }

    if (action === 'announcements' || action === 'annmanage') {
      const staff = action === 'annmanage';
      if (staff) needStaff();
      const items = cloud.care.announcements(staff);
      return menu(ctx, '📣 Pengumuman Cloud', [items.length ? 'Pilih pengumuman untuk membaca.' : 'Belum ada pengumuman.'],
        items, a => staff ? `${stateFor(a)} · ${a.title}` : a.title, (c, a) => {
          const live = cloud.care.announcements(staff).find(v => v.id === a.id);
          if (!live) throw new Error('Pengumuman sudah tidak tersedia.');
          return view(c, '📣 ' + live.title,
            [...(staff ? [stateFor(live), `${date(live.starts_at)} – ${date(live.ends_at)}`] : []), live.body],
            [...(staff && !live.withdrawn ? [[cb('Tarik pengumuman', 'annwithdraw:' + live.id)]] : []),
              [cb('Kembali', staff ? 'annmanage' : 'announcements')]]);
        }, staff ? 'admin' : 'home', staff, staff ? [[cb('Tulis pengumuman', 'anncompose')]] : []);
    }
    if (action === 'anncompose' || action === 'annwithdraw') {
      needStaff();
      if (action === 'anncompose') {
        set(ctx, { step: 'notice-compose', staff: true });
        return prompt(ctx, 'Tulis pengumuman', [
          'Format: judul | isi | mulai dalam jam | durasi dalam jam',
          'Contoh: Jadwal layanan | Layanan dukungan tutup pukul 20.00 | 0 | 24',
          'Gunakan mulai 0 untuk langsung tayang. Pengumuman tampil di menu; bot tidak mengirim broadcast.',
        ]);
      }
      const a = cloud.care.announcements(true).find(v => v.id === arg);
      if (!a || a.withdrawn) throw new Error('Pengumuman sudah ditarik.');
      return confirm(ctx, 'Tarik pengumuman?', [a.title], c => {
        cloud.care.withdraw(actor, arg);
        return view(c, 'Pengumuman ditarik', [a.title], [[cb('Kelola pengumuman', 'annmanage')]]);
      }, 'annmanage', true);
    }

    if (action === 'notify' || action === 'notoggle') {
      if (action === 'notoggle') cloud.care.togglePreference(actor, arg);
      const p = cloud.care.preferences(actor);
      return view(ctx, '🔔 Notifikasi Saya', [
        'Ketuk untuk mengubah. Struk pembayaran tetap dikirim.',
      ], Object.entries(preferenceNames).map(([key, name]) =>
        [cb(`${p[key] ? 'Aktif' : 'Nonaktif'} · ${name}`, 'notoggle:' + key)]));
    }
    if (action === 'svcalias' || action === 'svcexport') {
      const row = cloud.commerce.myOrder(actor, arg);
      if (row.state !== 'active') throw new Error('VPS belum tersedia.');
      if (action === 'svcalias') {
        set(ctx, { step: 'service-alias', orderId: arg });
        return prompt(ctx, 'Ubah nama VPS', [
          'Nama ini membantu mengenali layanan di Telegram. Hostname di provider tetap sama.',
          'Kirim nama baru (2–30 karakter) atau - untuk menghapus.',
        ]);
      }
      const source = await cloud.care.downloadService(actor, arg);
      return ctx.replyWithDocument({ source, filename: `apxid-vps-${row.id}.txt` }, { protect_content: true });
    }
  }

  async function text(ctx, cloud, session, value, clear) {
    const actor = own(ctx);
    if (session.step === 'ticket-create') {
      const t = cloud.care.createTicket(actor, session.category, value, session.orderId);
      clear();
      return showTicket(ctx, cloud, t.id, false);
    }
    if (session.step === 'ticket-reply') {
      cloud.care.reply(session.ticketId, actor, session.staff, value);
      clear();
      return showTicket(ctx, cloud, session.ticketId, session.staff);
    }
    if (session.step === 'service-alias') {
      cloud.care.setAlias(actor, session.orderId, value);
      clear();
      return view(ctx, value === '-' ? 'Nama VPS dihapus' : 'Nama VPS disimpan', [],
        [[cb('Kelola VPS', 'vps:' + session.orderId)]]);
    }
    const parts = value.split('|').map(x => x.trim());
    if (parts.length !== 4 || !/^\d{1,3}$/.test(parts[2]) || !/^\d{1,3}$/.test(parts[3])) {
      throw new Error('Pengumuman: format atau waktu tidak valid.');
    }
    const [title, body, start, hours] = parts;
    if (title.length > 60 || body.length > 1000) throw new Error('Pengumuman: judul maksimal 60, isi maksimal 1.000 karakter.');
    return confirm(ctx, 'Terbitkan pengumuman?', [title, body, `Mulai dalam ${start} jam · durasi ${hours} jam`], c => {
      cloud.care.addAnnouncement(actor, title, body, Number(start), Number(hours));
      return view(c, 'Pengumuman disimpan', [title], [[cb('Kelola pengumuman', 'annmanage')]]);
    }, 'annmanage', true);
  }
  return { callback, text };
}

const careActions = new Set([
  'helpdesk','tkcreate','tkqueue','ticket','tkhistory','tkreply','tkassign','tkrelease','tkclose','tkreopen','tkrating','tkrate',
  'announcements','annmanage','anncompose','annwithdraw','notify','notoggle','svcalias','svcexport',
]);
module.exports = { createCareUI, careActions, ticketSteps };
