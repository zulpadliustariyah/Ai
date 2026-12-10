'use strict';

const { randomUUID } = require('node:crypto');
const { receiptData, sendReceipt } = require('../receipts');
const { productName } = require('./rdp');

const DAY = 86_400_000;
const groups = {
  all: '',
  awaiting: "AND state IN ('pending','invoice_creating','wallet_pending','wallet_refunding')",
  paid: "AND paid_at IS NOT NULL AND state IN ('paid','active','provisioning')",
  attention: "AND state IN ('invoice_unknown','stock_review','payment_review','uncertain','delete_review')",
  finished: "AND state IN ('deleted','expired','refunded','wallet_declined')",
};

function matchOffers(items, query = '', sort = 'price') {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return items.filter(v => {
    const haystack = `${v.provider} ${v.region} ${v.os} ${v.size} ${v.cpu}vcpu ${Math.floor(v.ram / 1024)}gb ${v.storage}gb`.toLowerCase();
    return terms.every(term => haystack.includes(term));
  }).sort((a, b) => {
    if (sort === 'ram' && b.ram !== a.ram) return b.ram - a.ram;
    if (sort === 'cpu' && b.cpu !== a.cpu) return b.cpu - a.cpu;
    return a.amount - b.amount || a.region.localeCompare(b.region);
  });
}

const offerKey = v => JSON.stringify([v.product || 'vps', v.provider, v.region, v.size, v.image, v.tier, v.days]);
const offerSnapshot = v => ({
  provider: v.provider, region: v.region, size: v.size, image: v.image, os: v.os, tier: v.tier, days: v.days,
  ...(v.product === 'rdp' && { product: 'rdp' }),
});

function purchaseReceipt(row, payment) {
  if (!row.paid_at || !payment) return null;
  const c = row.config;
  return receiptData({
    id: row.id, product: `${productName(c)} · ${c.tier}`,
    detail: `${c.provider.toUpperCase()} / ${c.region} / ${c.days} hari`,
    method: c.paymentMethod === 'wallet' ? 'Saldo Bot' : 'QRIS', amount: row.amount, total: payment.payable, paidAt: row.paid_at,
  });
}

function csvCell(value) {
  let str = String(value ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ');
  if (/^\s*[=+\-@]/.test(str)) str = "'" + str;
  return '"' + str.replace(/"/g, '""') + '"';
}

function createExperience({ store, commerce, now = Date.now }) {
  const notice = (id, kind) => store.get('SELECT * FROM order_notices WHERE order_id=? AND kind=?', id, kind);
  const addNotice = (id, kind, data) => {
    if (!data) return;
    const t = now();
    store.run('INSERT OR IGNORE INTO order_notices(order_id,kind,payload,created_at,next_at) VALUES (?,?,?,?,?)',
      id, kind, JSON.stringify(data), t, t);
  };
  function queueExpiry() {
    const t = now();
    const rows = store.all(`SELECT id, paid_at + CAST(json_extract(config,'$.days') AS INTEGER)*? AS end_at
      FROM orders WHERE state='active' AND end_at > ? AND end_at <= ?
        AND NOT EXISTS (SELECT 1 FROM cloud_preferences p WHERE p.customer=orders.customer AND p.kind='expiry' AND p.enabled=0)
        AND NOT EXISTS (SELECT 1 FROM order_notices n WHERE n.order_id=orders.id AND n.kind='expiry')
      ORDER BY end_at LIMIT 25`, DAY, t, t + 3 * DAY);
    for (const r of rows) addNotice(r.id, 'expiry', { endAt: r.end_at });
  }

  async function dispatch(telegram, id, kind = 'receipt') {
    if (!telegram) return false;
    const t = now();
    const lease = randomUUID();
    const taken = store.run(`UPDATE order_notices SET lease=?,lease_until=?,attempts=attempts+1
      WHERE order_id=? AND kind=? AND sent_at IS NULL AND next_at<=? AND (lease_until IS NULL OR lease_until<=?)`,
      lease, t + 9 * 60_000, id, kind, t, t);
    if (!taken) return false;
    const row = notice(id, kind);
    const order = commerce.order(id);
    const payload = JSON.parse(row.payload);
    try {
      if (kind === 'receipt') await sendReceipt(telegram, order.customer, payload, 'ec:order:' + id);
      else if (store.get("SELECT enabled FROM cloud_preferences WHERE customer=? AND kind='expiry'", order.customer)?.enabled === 0) {
        store.run('UPDATE order_notices SET lease=NULL,lease_until=NULL WHERE order_id=? AND kind=? AND lease=?', id, kind, lease);
        return false;
      } else if (order.state === 'active' && payload.endAt > now()) {
        await telegram.sendMessage(order.customer, `⏰ Paket VPS akan berakhir pada ${new Date(payload.endAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB. Hubungi support untuk perpanjangan.`, {
          reply_markup: { inline_keyboard: [[{ text: 'Buka pesanan', callback_data: 'ec:order:' + id }]] },
        });
      }
      store.run('UPDATE order_notices SET sent_at=?,lease=NULL,lease_until=NULL WHERE order_id=? AND kind=? AND lease=?',
        now(), id, kind, lease);
      return true;
    } catch (err) {
      const requested = err?.response?.parameters?.retry_after;
      const delay = Number.isFinite(requested) && requested > 0 ? requested * 1000 :
        err?.response?.error_code === 403 ? DAY : Math.min(3600_000, 30_000 * 2 ** Math.min(row.attempts, 7));
      store.run('UPDATE order_notices SET next_at=?,lease=NULL,lease_until=NULL WHERE order_id=? AND kind=? AND lease=?',
        now() + delay, id, kind, lease);
      return false;
    }
  }

  async function drain(telegram) {
    queueExpiry();
    const t = now();
    const rows = store.all(`SELECT n.order_id,n.kind FROM order_notices n JOIN orders o ON o.id=n.order_id
      WHERE n.sent_at IS NULL AND n.next_at<=? AND (n.lease_until IS NULL OR n.lease_until<=?)
        AND (n.kind='receipt' OR NOT EXISTS (SELECT 1 FROM cloud_preferences p
          WHERE p.customer=o.customer AND p.kind='expiry' AND p.enabled=0))
      ORDER BY n.next_at LIMIT 12`, t, t);
    for (const row of rows) await dispatch(telegram, row.order_id, row.kind);
  }

  async function resend(telegram, customer, id) {
    const row = commerce.myOrder(customer, id);
    const saved = notice(id, 'receipt');
    if (!row.paid_at) throw new Error('Pesanan belum terverifikasi.');
    const data = saved ? JSON.parse(saved.payload) : purchaseReceipt(row, commerce.payment(id));
    if (!data) throw new Error('Pesanan belum memiliki data struk.');
    await sendReceipt(telegram, customer, data, 'ec:order:' + id);
  }

  function orders(customer, group = 'all') {
    if (!Object.hasOwn(groups, group)) return [];
    return store.all(`SELECT id FROM orders WHERE customer=? ${groups[group]} ORDER BY created_at DESC LIMIT 100`, customer)
      .map(v => commerce.order(v.id));
  }
  function expiring(customer) {
    return store.all(`SELECT id, paid_at + CAST(json_extract(config,'$.days') AS INTEGER)*? AS end_at
      FROM orders WHERE customer=? AND state='active' AND paid_at IS NOT NULL ORDER BY end_at LIMIT 100`, DAY, customer)
      .map(r => ({ ...commerce.order(r.id), endAt: r.end_at }));
  }
  function favorites(customer) {
    return store.all('SELECT id,selection FROM catalog_favorites WHERE customer=? ORDER BY created_at DESC', customer)
      .map(row => ({ id: row.id, ...JSON.parse(row.selection) }));
  }
  function saveFavorite(customer, selection) {
    return store.tx(() => {
      const old = favorites(customer);
      const body = offerSnapshot(selection);
      const same = old.find(v => offerKey(v) === offerKey(body));
      if (same) return same.id;
      if (old.length >= 20) throw new Error('Pilihan tersimpan maksimal 20. Hapus satu terlebih dahulu.');
      const id = randomUUID();
      store.run('INSERT INTO catalog_favorites VALUES (?,?,?,?)', customer, id, JSON.stringify(body), now());
      return id;
    });
  }
  function removeFavorite(customer, id) {
    store.run('DELETE FROM catalog_favorites WHERE customer=? AND id=?', customer, id);
  }
  function summary(days) {
    const since = now() - days * DAY;
    return store.get(`SELECT COUNT(*) AS orders,
      COALESCE(SUM(o.paid_at IS NOT NULL),0) AS paid,
      COALESCE(SUM(CASE WHEN o.paid_at IS NOT NULL THEN o.amount ELSE 0 END),0) AS products,
      COALESCE(SUM(CASE WHEN o.paid_at IS NOT NULL THEN p.payable ELSE 0 END),0) AS collected,
      COALESCE(SUM(CASE WHEN o.state='refunded' THEN p.payable ELSE 0 END),0) AS refunded,
      COALESCE(SUM(o.state IN ('payment_review','stock_review','uncertain','delete_review')),0) AS attention
      FROM orders o JOIN payments p ON p.order_id=o.id WHERE o.created_at>=?`, since);
  }
  function exportSales(days) {
    const rows = store.all(`SELECT o.id,o.state,o.created_at,o.paid_at,o.amount,p.payable,
      json_extract(o.config,'$.tier') AS tier, json_extract(o.config,'$.region') AS region
      FROM orders o JOIN payments p ON p.order_id=o.id WHERE o.created_at>=?
      ORDER BY o.created_at DESC LIMIT 5000`, now() - days * DAY);
    const iso = v => v ? new Date(v).toISOString() : '';
    const header = 'id,status,dibuat_utc,dibayar_utc,tier,region,subtotal_idr,total_invoice_idr';
    return Buffer.from('\ufeff' + [header, ...rows.map(r => [r.id,r.state,iso(r.created_at),iso(r.paid_at),r.tier,r.region,r.amount,r.payable].map(csvCell).join(','))].join('\r\n') + '\r\n');
  }
  return { dispatch, drain, resend, orders, expiring, favorites, saveFavorite, removeFavorite, summary, exportSales };
}

module.exports = { createExperience, matchOffers, offerKey, purchaseReceipt, csvCell };
