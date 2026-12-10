'use strict';

const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');

const HOUR = 3_600_000;
const categories = Object.freeze({ order: 'Pesanan & pembayaran', vps: 'VPS & akses', dns: 'Domain & DNS', other: 'Lainnya' });
const preferenceNames = Object.freeze({ ticket: 'Balasan tiket', ready: 'VPS siap', expiry: 'Masa aktif VPS' });

function validateText(value, min, max, field) {
  const text = typeof value === 'string' ? value.replace(/[\r\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim() : '';
  if (text.length < min || text.length > max) throw new Error(`${field}: gunakan ${min}–${max} karakter.`);
  return text;
}

function watchInstance(store, orderId, providerId, time) {
  store.run(`INSERT INTO instance_watch VALUES (?,?,?,?,NULL,NULL)
    ON CONFLICT(order_id) DO UPDATE SET provider_id=excluded.provider_id,next_at=excluded.next_at,
      expires_at=excluded.expires_at,claim=NULL,lease_until=NULL`,
    orderId, providerId, time + 20_000, time + 24 * HOUR);
}

function createCare({ store, vault, accounts, commerce, isAdmin, now = Date.now }) {
  const ticket = id => store.get('SELECT * FROM support_tickets WHERE id=?', id);
  const ownOrStaff = (id, actor, staff) => {
    const t = ticket(id);
    if (!t || (!staff && t.customer !== actor)) throw new Error('Tiket tidak ditemukan.');
    return t;
  };
  const canWork = (t, actor, staff) => {
    if (staff && t.assigned_to !== actor) throw new Error('Tiket belum ditugaskan kepada Anda.');
  };
  const preferences = customer => {
    const rows = store.all('SELECT kind,enabled FROM cloud_preferences WHERE customer=?', customer);
    return { ticket: true, ready: true, expiry: true, ...Object.fromEntries(rows.map(r => [r.kind, Boolean(r.enabled)])) };
  };
  function setPreferences(customer, patch) {
    return store.tx(() => {
      for (const [kind,enabled] of Object.entries(patch)) {
        if (!Object.hasOwn(preferenceNames,kind) || typeof enabled !== 'boolean') throw new Error('Pilihan notifikasi tidak valid.');
        store.run(`INSERT INTO cloud_preferences VALUES (?,?,?)
          ON CONFLICT(customer,kind) DO UPDATE SET enabled=excluded.enabled`,customer,kind,Number(enabled));
      }
      return preferences(customer);
    });
  }
  function togglePreference(customer, kind) {
    if (!Object.hasOwn(preferenceNames, kind)) throw new Error('Pilihan notifikasi tidak valid.');
    store.run(`INSERT INTO cloud_preferences VALUES (?,?,0)
      ON CONFLICT(customer,kind) DO UPDATE SET enabled=1-enabled`, customer, kind);
  }
  function enqueue(id, kind, recipient, isStaff, subject, providerId = null) {
    store.run(`INSERT OR IGNORE INTO care_outbox(id,kind,recipient,staff,subject,provider_id,next_at)
      VALUES (?,?,?,?,?,?,?)`, id, kind, recipient, Number(isStaff), subject, providerId, now());
  }
  const scope = (id, mid) => `cloud-support:${id}:${mid}`;
  function logMessage(t, actor, staff, message) {
    const mid = randomUUID();
    const t0 = now();
    store.run('INSERT INTO support_messages VALUES (?,?,?,?,?,?)', mid, t.id, actor, Number(staff),
      vault.seal(message, scope(t.id, mid)), t0);
    store.run('UPDATE support_tickets SET updated_at=? WHERE id=?', t0, t.id);
    if (staff) enqueue(mid, 'ticket', t.customer, false, t.id);
    else if (t.assigned_to) enqueue(mid, 'ticket', t.assigned_to, true, t.id);
  }
  function createTicket(customer, category, body, orderId) {
    if (!Object.hasOwn(categories, category)) throw new Error('Tiket: kategori tidak valid.');
    const message = validateText(body, 8, 1200, 'Tiket');
    if (orderId) commerce.myOrder(customer, orderId);
    const id = randomUUID();
    const time = now();
    return store.tx(() => {
      if (store.get('SELECT id FROM support_tickets WHERE customer=? AND created_at>? LIMIT 1', customer, time - 60_000)) {
        throw new Error('Tiket: tunggu satu menit untuk membuka tiket lain.');
      }
      if (store.get("SELECT COUNT(*) AS n FROM support_tickets WHERE customer=? AND state='open'", customer).n >= 5) {
        throw new Error('Tiket: maksimal lima tiket terbuka.');
      }
      store.run("INSERT INTO support_tickets(id,customer,order_id,category,state,created_at,updated_at) VALUES (?,?,?,?,'open',?,?)",
        id, customer, orderId || null, category, time, time);
      logMessage(ticket(id), customer, false, message);
      accounts.audit(customer, 'support.created', id);
      return ticket(id);
    });
  }
  function tickets(actor, staff, filter = 'open') {
    if (!staff) return store.all('SELECT * FROM support_tickets WHERE customer=? ORDER BY updated_at DESC LIMIT 100', actor);
    if (filter === 'mine') return store.all("SELECT * FROM support_tickets WHERE state='open' AND assigned_to=? ORDER BY updated_at DESC LIMIT 100", actor);
    if (filter === 'unassigned') return store.all("SELECT * FROM support_tickets WHERE state='open' AND assigned_to IS NULL ORDER BY created_at LIMIT 100");
    const state = filter === 'closed' ? 'closed' : 'open';
    return store.all('SELECT * FROM support_tickets WHERE state=? ORDER BY updated_at DESC LIMIT 100', state);
  }
  function reply(id, actor, staff, body) {
    const message = validateText(body, 2, 1200, 'Balasan');
    return store.tx(() => {
      const t = ownOrStaff(id, actor, staff);
      canWork(t, actor, staff);
      if (t.state !== 'open') throw new Error('Tiket telah ditutup.');
      if (store.get('SELECT COUNT(*) AS n FROM support_messages WHERE ticket_id=?', id).n >= 200) {
        throw new Error('Tiket mencapai batas 200 pesan. Buka tiket baru untuk melanjutkan.');
      }
      if (store.get('SELECT id FROM support_messages WHERE ticket_id=? AND sender=? AND created_at>? LIMIT 1',
        id, actor, now() - 15_000)) throw new Error('Balasan: tunggu 15 detik sebelum mengirim lagi.');
      logMessage(t, actor, staff, message);
      accounts.audit(actor, 'support.message', id);
      return ticket(id);
    });
  }
  function assign(id, actor, staff, release = false) {
    if (!staff) throw new Error('Akses khusus admin.');
    return store.tx(() => {
      const t = ownOrStaff(id, actor, true);
      if (t.state !== 'open') throw new Error('Tiket telah ditutup.');
      const changed = release ?
        store.run('UPDATE support_tickets SET assigned_to=NULL,updated_at=? WHERE id=? AND assigned_to=?', now(), id, actor) :
        store.run('UPDATE support_tickets SET assigned_to=?,updated_at=? WHERE id=? AND assigned_to IS NULL', actor, now(), id);
      if (!changed) throw new Error('Tiket sudah berubah penugasan.');
      accounts.audit(actor, release ? 'support.released' : 'support.assigned', id);
      return ticket(id);
    });
  }
  function state(id, actor, staff, reopen) {
    return store.tx(() => {
      const t = ownOrStaff(id, actor, staff);
      if (!reopen || t.assigned_to) canWork(t, actor, staff);
      const time = now();
      if (reopen) {
        if (t.state !== 'closed' || t.closed_at < time - 7 * 24 * HOUR) throw new Error('Tiket: batas buka kembali tujuh hari.');
        if (store.get('SELECT COUNT(*) AS n FROM support_tickets WHERE customer=? AND state=\'open\'', t.customer).n >= 5) {
          throw new Error('Tiket: maksimal lima tiket terbuka.');
        }
        store.run("UPDATE support_tickets SET state='open',assigned_to=NULL,closed_at=NULL,updated_at=? WHERE id=?", time, id);
      } else {
        if (t.state !== 'open') throw new Error('Tiket telah ditutup.');
        store.run("UPDATE support_tickets SET state='closed',closed_at=?,updated_at=? WHERE id=?", time, time, id);
      }
      if (staff) enqueue(randomUUID(), 'ticket', t.customer, false, id);
      else if (t.assigned_to) enqueue(randomUUID(), 'ticket', t.assigned_to, true, id);
      accounts.audit(actor, reopen ? 'support.reopened' : 'support.closed', id);
      return ticket(id);
    });
  }
  function rate(id, customer, rating) {
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('Tiket: pilih nilai dari 1 sampai 5.');
    if (!store.run("UPDATE support_tickets SET rating=? WHERE id=? AND customer=? AND state='closed' AND rating IS NULL",
      rating, id, customer)) throw new Error('Tiket belum ditutup atau sudah dinilai.');
  }
  function messages(id, actor, staff) {
    ownOrStaff(id, actor, staff);
    return store.all('SELECT * FROM support_messages WHERE ticket_id=? ORDER BY created_at,rowid', id).map(m => ({
      id: m.id, staff: Boolean(m.staff), at: m.created_at, text: vault.open(m.envelope, scope(id, m.id)),
    }));
  }
  function feedback() {
    return store.get('SELECT COUNT(rating) AS rated, ROUND(AVG(rating),1) AS average FROM support_tickets');
  }

  function addAnnouncement(actor, title, body, wait, duration) {
    title = validateText(title, 3, 60, 'Pengumuman');
    body = validateText(body, 5, 1000, 'Pengumuman');
    if (!Number.isInteger(wait) || wait < 0 || wait > 168 || !Number.isInteger(duration) || duration < 1 || duration > 168) {
      throw new Error('Pengumuman: mulai 0–168 jam, durasi 1–168 jam.');
    }
    return store.tx(() => {
      const id = randomUUID();
      const start = now() + wait * HOUR;
      store.run('INSERT INTO cloud_announcements VALUES (?,?,?,?,?,?,0)', id, actor, title, body, start, start + duration * HOUR);
      accounts.audit(actor, 'announcement.created', id);
      return id;
    });
  }
  const announcements = (staff = false) => staff ?
    store.all('SELECT * FROM cloud_announcements ORDER BY starts_at DESC LIMIT 50') :
    store.all('SELECT id,title,body,starts_at,ends_at FROM cloud_announcements WHERE withdrawn=0 AND starts_at<=? AND ends_at>? ORDER BY starts_at DESC LIMIT 30',
      now(), now());
  function withdraw(actor, id) {
    return store.tx(() => {
      if (!store.run('UPDATE cloud_announcements SET withdrawn=1 WHERE id=? AND withdrawn=0', id)) throw new Error('Pengumuman sudah ditarik.');
      accounts.audit(actor, 'announcement.withdrawn', id);
    });
  }
  const aliases = customer => Object.fromEntries(store.all(`SELECT a.order_id,a.alias FROM service_aliases a
    JOIN orders o ON o.id=a.order_id WHERE o.customer=?`, customer).map(a => [a.order_id, a.alias]));
  function setAlias(customer, id, name) {
    const row = commerce.myOrder(customer, id);
    if (row.state !== 'active') throw new Error('VPS belum tersedia.');
    if (name === '-') store.run('DELETE FROM service_aliases WHERE order_id=?', id);
    else {
      if (!/^[\p{L}\p{N} ._-]{2,30}$/u.test(name || '')) throw new Error('Nama VPS: gunakan 2–30 huruf, angka, spasi, atau ._-');
      store.run('INSERT INTO service_aliases VALUES (?,?) ON CONFLICT(order_id) DO UPDATE SET alias=excluded.alias', id, name);
    }
  }
  async function downloadService(customer, id) {
    const row = commerce.myOrder(customer, id);
    const vps = await commerce.instanceAction(customer, id, 'details');
    const c = row.config;
    const text = [
      'APXID • Profil VPS', `ID pesanan: ${id}`, `Alias: ${aliases(customer)[id] || '-'}`, `Hostname: ${c.hostname}`,
      `Provider: ${c.provider} / ${c.region}`, c.staffProvision ? 'Pembuatan layanan oleh admin' : `Paket: ${c.tier} · ${c.days} hari`, `OS: ${c.os}`,
      `Spesifikasi: ${c.cpu} vCPU · ${c.ram} MB RAM · ${c.storage} GB`,
      `Status provider: ${vps.status || '-'}`, `IP publik: ${isIP(vps.publicIp) ? vps.publicIp : '-'}`,
    ];
    return Buffer.from(text.map(line => line.replace(/[\r\n\u0000-\u001F]/g, ' ')).join('\n') + '\n', 'utf8');
  }

  async function checkReadiness() {
    const time = now();
    store.run(`DELETE FROM instance_watch WHERE expires_at<=? OR NOT EXISTS (
      SELECT 1 FROM orders WHERE orders.id=instance_watch.order_id AND state='active'
    )`, time);
    const watches = store.all(`SELECT w.*,o.customer FROM instance_watch w JOIN orders o ON o.id=w.order_id
      LEFT JOIN cloud_preferences p ON p.customer=o.customer AND p.kind='ready'
      WHERE w.next_at<=? AND (w.lease_until IS NULL OR w.lease_until<=?) AND COALESCE(p.enabled,1)=1
      ORDER BY w.next_at LIMIT 4`, time, time);
    await Promise.all(watches.map(async row => {
      const claim = randomUUID();
      if (!store.run(`UPDATE instance_watch SET claim=?,lease_until=? WHERE order_id=? AND provider_id=?
        AND (lease_until IS NULL OR lease_until<=?) AND next_at<=?`,
      claim, time + 60_000, row.order_id, row.provider_id, time, time)) return;
      try {
        const vps = await commerce.instanceAction(row.customer, row.order_id, 'details');
        if (vps.id === row.provider_id && String(vps.status).toUpperCase() === 'ACTIVE' && isIP(vps.publicIp)) {
          store.tx(() => {
            if (store.run(`DELETE FROM instance_watch WHERE order_id=? AND provider_id=? AND claim=?
              AND EXISTS (SELECT 1 FROM orders WHERE id=? AND state='active')`, row.order_id, row.provider_id, claim, row.order_id)) {
              enqueue(claim, 'ready', row.customer, false, row.order_id, row.provider_id);
            }
          });
          return;
        }
      } catch { /* provider status is unknown; check again on the next interval */ }
      store.run('UPDATE instance_watch SET claim=NULL,lease_until=NULL,next_at=? WHERE order_id=? AND claim=?',
        now() + 2 * 60_000, row.order_id, claim);
    }));
  }
  async function deliver(telegram, item) {
    const stamp = now();
    const claim = randomUUID();
    if (!store.run(`UPDATE care_outbox SET claim=?,lease_until=?,attempts=attempts+1
      WHERE id=? AND next_at<=? AND (lease_until IS NULL OR lease_until<=?)`, claim, stamp + 9 * 60_000, item.id, stamp, stamp)) return;
    const remove = () => store.run('DELETE FROM care_outbox WHERE id=? AND claim=?', item.id, claim);
    try {
      const p = preferences(item.recipient);
      if (!p[item.kind] || (item.staff && !await isAdmin(item.recipient))) { remove(); return; }
      if (item.kind === 'ready') {
        const linked = store.get(`SELECT c.provider_id,o.state FROM cloud_instances c JOIN orders o ON o.id=c.order_id WHERE c.order_id=?`, item.subject);
        if (linked?.provider_id !== item.provider_id || linked.state !== 'active') { remove(); return; }
        const status = await commerce.sendAccess(telegram, item.recipient, item.subject, { providerId: item.provider_id });
        if (status === 'waiting' || status === 'busy') throw new Error('Access delivery pending');
        remove();
        return;
      }
      const callback = `ec:ticket:${item.subject}:${item.staff ? 'staff' : 'mine'}`;
      await telegram.sendMessage(item.recipient, '🎫 Ada pembaruan pada tiket APXID.', {
        protect_content: true, reply_markup: { inline_keyboard: [[{ text: 'Buka di APXID', callback_data: callback }]] },
      });
      remove();
    } catch (err) {
      if (item.attempts >= 7 || err?.response?.error_code === 403) remove();
      else {
        const retry = Number(err?.response?.parameters?.retry_after);
        store.run('UPDATE care_outbox SET claim=NULL,lease_until=NULL,next_at=? WHERE id=? AND claim=?',
          now() + (retry > 0 ? retry * 1000 : Math.min(HOUR, 60_000 * 2 ** item.attempts)), item.id, claim);
      }
    }
  }
  async function poll(telegram) {
    if (!telegram) return;
    await checkReadiness();
    const time = now();
    const due = store.all('SELECT * FROM care_outbox WHERE next_at<=? AND (lease_until IS NULL OR lease_until<=?) ORDER BY next_at LIMIT 12', time, time);
    for (const item of due) await deliver(telegram, item);
  }
  return { createTicket, tickets, getTicket: ownOrStaff, reply, assign, state, rate, messages, feedback,
    addAnnouncement, announcements, withdraw, preferences, togglePreference, setPreferences, aliases, setAlias, downloadService, poll };
}

module.exports = { createCare, watchInstance, categories, preferenceNames };
