'use strict';

const keyName = 'gateway_key';
const keyScope = 'cloud-settings:apexid-key';
const saleKey = { vps: 'vps_sales', rdp: 'rdp_sales' };

function createConfiguration({ store, vault, audit, isAdmin, isOwner, probeKey, defaults, gatewayAvailable, walletAvailable = false }) {
  const get = name => store.get('SELECT value FROM cloud_settings WHERE name=?', name)?.value;
  const write = (name, value) => store.run(`INSERT INTO cloud_settings VALUES (?,?)
    ON CONFLICT(name) DO UPDATE SET value=excluded.value`, name, value);
  const wanted = product => (get(saleKey[product]) ?? String(defaults[product] === true)) === 'true';
  const storedKey = () => get(keyName);
  const apiKey = () => {
    const sealed = storedKey();
    return sealed ? vault.open(sealed, keyScope) : defaults.apiKey || '';
  };
  const paymentOpen = () => Boolean(store.get(`SELECT 1 FROM orders WHERE state IN
    ('invoice_creating','invoice_unknown','pending','payment_review') LIMIT 1`));
  const ready = () => {
    try { return gatewayAvailable() && Boolean(apiKey()); } catch { return false; }
  };
  const canSell = (product, method = 'any') => wanted('vps') && (product !== 'rdp' || wanted('rdp')) &&
    (method === 'wallet' ? walletAvailable : method === 'qris' ? ready() : walletAvailable || ready());
  const linodeLimit = () => get('linode_limit');

  async function setSale(actor, product, enabled) {
    if (!await isAdmin(actor)) throw new Error('Akses khusus Admin atau Owner.');
    if (!(product === 'all' || Object.hasOwn(saleKey, product)) || typeof enabled !== 'boolean') throw new Error('Pilihan penjualan tidak valid.');
    store.tx(() => {
      if (enabled && !walletAvailable && (!gatewayAvailable() || !apiKey())) throw new Error('Penjualan: siapkan koneksi QRIS terlebih dahulu.');
      if (enabled && product === 'rdp' && !wanted('vps')) throw new Error('Penjualan: aktifkan VPS terlebih dahulu.');
      for (const key of product === 'all' ? Object.values(saleKey) : [saleKey[product]]) write(key, String(enabled));
      if (product === 'vps' && !enabled) write(saleKey.rdp, 'false');
      audit(actor, 'cloud.sales.' + product, enabled ? 'enabled' : 'disabled');
    });
  }

  async function prepareGatewayKey(actor, token) {
    if (!await isOwner(actor)) throw new Error('Akses khusus Owner untuk kunci QRIS.');
    if (!/^[\x21-\x7e]{8,512}$/.test(token)) throw new Error('Token API tidak valid.');
    if (paymentOpen()) throw new Error('Pesanan QRIS belum selesai. Selesaikan invoice dan pemeriksaan pembayaran sebelum mengganti kunci.');
    const previous = storedKey();
    if (!await probeKey(token)) {
      audit(actor, 'cloud.qris.key_test', 'apexid', 'FAILED');
      throw new Error('Token QRIS belum tervalidasi. Periksa kunci dan status gateway ApexID.');
    }
    if (!await isOwner(actor)) throw new Error('Akses khusus Owner untuk kunci QRIS.');
    return { previous, sealed: vault.seal(token, keyScope) };
  }

  async function saveGatewayKey(actor, { previous, sealed }) {
    if (!await isOwner(actor)) throw new Error('Akses khusus Owner untuk kunci QRIS.');
    store.tx(() => {
      if (paymentOpen()) throw new Error('Pesanan QRIS belum selesai. Selesaikan invoice sebelum mengganti kunci.');
      if (storedKey() !== previous) throw new Error('Token QRIS sudah berubah. Buka kembali pengaturan.');
      write(keyName, sealed);
      audit(actor, 'cloud.qris.key_saved', 'apexid');
    });
  }

  async function checkGateway(actor) {
    if (!await isAdmin(actor)) throw new Error('Akses khusus Admin atau Owner.');
    const key = apiKey();
    const connected = Boolean(gatewayAvailable() && key && await probeKey(key));
    audit(actor, 'cloud.qris.key_test', 'apexid', connected ? 'ok' : 'FAILED');
    return connected;
  }

  async function useDefaultGateway(actor) {
    if (!await isOwner(actor)) throw new Error('Akses khusus Owner untuk kunci QRIS.');
    store.tx(() => {
      if (!defaults.apiKey || !gatewayAvailable()) throw new Error('Penjualan: QRIS bawaan belum tersedia.');
      if (paymentOpen()) throw new Error('Pesanan QRIS belum selesai. Selesaikan invoice sebelum mengganti sumber QRIS.');
      store.run('DELETE FROM cloud_settings WHERE name=?', keyName);
      audit(actor, 'cloud.qris.default_restored', 'apexid');
    });
  }

  async function setLinodeLimit(actor, limit) {
    if (!await isAdmin(actor)) throw new Error('Akses khusus Admin atau Owner.');
    if (limit !== '' && (!/^\d{1,6}(?:\.\d{1,2})?$/.test(limit) || Number(limit) <= 0)) {
      throw new Error('Harga: masukkan batas USD bulanan, misalnya 25.50, atau ketik tanpa.');
    }
    store.tx(() => {
      write('linode_limit', limit);
      audit(actor, 'cloud.linode.limit', 'linode');
    });
  }

  return {
    canSell, wanted, apiKey, setSale, checkGateway, walletAvailable, prepareGatewayKey, saveGatewayKey, useDefaultGateway, linodeLimit, setLinodeLimit,
    gatewayStatus: () => ({ ready: ready(),
      defaultReady: gatewayAvailable() && Boolean(defaults.apiKey),
      source: storedKey() ? 'telegram' : defaults.apiKey ? 'server' : null }),
  };
}

module.exports = { createConfiguration };
