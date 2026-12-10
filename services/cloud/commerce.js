'use strict';

const { locksApp } = require('./storage');

const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { verifiedPayment } = require('../apexid');
const { purchaseReceipt } = require('./experience');
const { watchInstance } = require('./care');
const { buyerKey, supportsDesktop, supportsOffer } = require('./rdp');

const DAY = 86_400_000;
const WARRANTY_RECHECK_MS = 120_000;
const TIERS = Object.freeze({
  SUBSLOW: { days: 1, replacements: 1, multiplier: 100 },
  MEDIUM: { days: 7, replacements: 2, multiplier: 125 },
  ULTRA: { days: 30, replacements: 3, multiplier: 160 },
});
const DURATIONS = [30, 60, 90];
const ENTRY_PRICE = 5000;
const entrySize = (cpu, ram) => cpu === 1 && ram === 1024;
const available = stock => ['AVAILABLE', 'LIMITED'].includes(stock.state);
const pairsAvailable = stock => stock.networks.some(n => stock.firewalls.some(f => f.network === n.id));
const imageFits = (image, size) => !(Number.isSafeInteger(image.bytes) && image.bytes > size.disk_gb * 1e9);

function quote(rule, tier, days) {
  if (!Object.hasOwn(TIERS, tier) || !DURATIONS.includes(days)) throw new Error('Tier atau durasi tidak valid.');
  const { monthlyUsd, fx, margin, regionAdjustment, operations, minimum, promo, multiplier } = rule;
  const validCost = rule.monthlyCostIdr === undefined ? [monthlyUsd, fx].every(n => Number.isFinite(n) && n > 0) :
    Number.isSafeInteger(rule.monthlyCostIdr) && rule.monthlyCostIdr > 0;
  if (!validCost ||
      ![margin, regionAdjustment, operations, minimum, promo].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (rule.basePrice !== undefined && (!Number.isSafeInteger(rule.basePrice) || rule.basePrice < 5000)) ||
      (multiplier != null && (!Number.isSafeInteger(multiplier) || multiplier < 100))) throw new Error('Aturan harga tidak valid.');
  const cost = Math.ceil(((rule.monthlyCostIdr ?? monthlyUsd * fx) + operations) * days / 30);
  if (rule.entryPromo === true && days === 30) return Math.ceil(ENTRY_PRICE * TIERS[tier].multiplier / 100);
  const factor = rule.guided ? (multiplier ?? 100) * TIERS[tier].multiplier / 100 : multiplier ?? TIERS[tier].multiplier;
  const standard = Math.ceil(Math.max((cost + regionAdjustment) * (100 + margin) * factor / 10000,
    (rule.basePrice || 0) * days * factor / 3000));
  const result = Math.max(5000, minimum, promo || standard);
  if (!Number.isSafeInteger(result)) throw new Error('Harga terlalu besar.');
  return result;
}

function createCommerce({ store, accounts, gateway, vault, wallet, now = Date.now, limits = { min: 1, max: 1_000_000 },
  salesEnabled = false, rdpSalesEnabled = false, rdp, isStaff = async () => false,
  canSell = product => salesEnabled && (product !== 'rdp' || rdpSalesEnabled) }) {
  const parse = row => row && { ...row, config: JSON.parse(row.config) };
  const order = id => parse(store.get('SELECT * FROM orders WHERE id=?', id));
  const myOrder = (customer, id) => {
    const row = order(id);
    if (!row || row.customer !== customer) throw new Error('Pesanan tidak ditemukan.');
    return row;
  };
  const payment = id => store.get('SELECT * FROM payments WHERE order_id=?', id);
  const instance = id => store.get('SELECT * FROM cloud_instances WHERE order_id=?', id);
  const change = (id, from, to) =>
    store.run('UPDATE orders SET state=?,updated_at=? WHERE id=? AND state=?', to, now(), id, from);
  const findRule = (id, region, size) => {
    const row = store.get('SELECT price FROM pricing_rules WHERE account_id=? AND region=? AND size=?', id, region, size);
    return row && JSON.parse(row.price);
  };
  const hasPair = (stock, config) => stock.networks.some(n => n.id === config.network) &&
    stock.firewalls.some(f => f.id === config.firewall && f.network === config.network);
  const ruleReady = (stock, rule) => rule && hasPair(stock, rule) &&
    (!rule.sshKey || stock.keys.some(k => k.id === rule.sshKey));
  const appliesEntryPromo = (rule, product, size) => rule.entryPromo === true && product !== 'rdp' &&
    entrySize(size.cpu_cores, size.ram_mb);
  const finalAmount = (rule, tier, days, product, size) =>
    quote({ ...rule, entryPromo: appliesEntryPromo(rule, product, size) }, tier, days) +
    (product === 'rdp' ? rule.rdpSurcharge * (days / 30) : 0);
  const hostnameValid = name => /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(name);
  const isStaffOrder = row => row.config.staffProvision === true;
  async function requireStaff(actor) {
    if (!await isStaff(actor)) throw new Error('Akses khusus Admin atau Owner.');
  }

  async function staffCatalog(actor, product, accountId) {
    await requireStaff(actor);
    if (!['vps','rdp'].includes(product)) throw new Error('Pesanan: jenis desktop tidak valid.');
    const rows = accounts.all(0).filter(a => a.provider === 'civo' && a.enabled && a.health !== 'invalid');
    if (!accountId) return rows.map(a => ({ id: a.id, name: a.name }));
    if (!rows.some(a => a.id === accountId)) return [];
    const stocks = await accounts.inventory(accountId);
    return stocks.filter(s => available(s) && pairsAvailable(s)).map(s => ({
      ...s, images: s.images.filter(i => s.sizes.some(size => imageFits(i, size) && (product === 'vps' || supportsDesktop(i, size)))),
    })).filter(s => s.images.length);
  }

  async function createStaffOrder(actor, id, choice, hostname, rdpPublicKey) {
    await requireStaff(actor);
    if (!hostnameValid(hostname)) throw new Error('Hostname: 1–32 karakter, huruf kecil, angka atau tanda hubung.');
    if (order(id)) {
      const row = myOrder(actor, id);
      if (!isStaffOrder(row)) throw new Error('Pesanan bukan provisioning admin.');
      return row;
    }
    if (!['vps', 'rdp'].includes(choice.product) || (choice.product === 'rdp' && !rdp)) throw new Error('Pesanan: produk admin tidak tersedia.');
    const [stock] = await accounts.inventory(choice.accountId, choice.region, true);
    const size = stock?.sizes?.find(s => s.name === choice.size);
    const image = stock?.images?.find(i => i.id === choice.image);
    if (!size || !image || !imageFits(image, size)) throw new Error('Stok atau konfigurasi berubah. Buka kembali menu admin.');
    const config = {
      staffProvision: true, ...(choice.product === 'rdp' && { product: 'rdp', rdpBuyerKey: buyerKey(rdpPublicKey) }),
      provider: 'civo', accountId: choice.accountId, region: choice.region, image: image.id, os: image.name,
      ...(image.username && { username: image.username }),
      size: size.name, cpu: size.cpu_cores, ram: size.ram_mb, storage: size.disk_gb, network: choice.network,
      firewall: choice.firewall, sshKey: null, shortName: hostname, hostname: `${hostname}-${id.slice(0,8)}`,
      tag: `apx-${id}`,
    };
    if (!staffSelectionAvailable(stock, config, size, image)) throw new Error('Stok atau firewall berubah. Pilih ulang dari menu admin.');
    await requireStaff(actor);
    return store.tx(() => {
      if (!order(id)) {
        store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)',
          id, actor, config.accountId, JSON.stringify(config), 0, 'staff_approved', now(), null, now());
        accounts.audit(actor, 'staff.provision_approved', id);
      }
      const row = myOrder(actor, id);
      if (!isStaffOrder(row)) throw new Error('Pesanan bukan provisioning admin.');
      return row;
    });
  }

  function staffSelectionAvailable(stock, config, size, image) {
    return available(stock) && size && image && !config.sshKey && hasPair(stock, config) &&
      (config.product !== 'rdp' || supportsDesktop(image, size));
  }

  function setRule(actor, id, region, size, rule) {
    if (accounts.get(0, id)?.provider !== 'civo' || !/^[\w.-]{1,64}$/.test(region) || !/^[\w.-]{1,64}$/.test(size) ||
      ![rule.network, rule.firewall].every(s => /^[\w-]{1,100}$/.test(s || '')) ||
      (rule.sshKey && !/^[\w-]{1,100}$/.test(rule.sshKey))) throw new Error('Akun, region, ukuran, network atau firewall tidak valid.');
    quote(rule, 'SUBSLOW', 90);
    if (rule.rdpImage !== undefined || rule.rdpSurcharge !== undefined) {
      if (!/^[\w.-]{1,100}$/.test(rule.rdpImage || '') ||
          !Number.isSafeInteger(rule.rdpSurcharge) || rule.rdpSurcharge < 0 || rule.rdpSurcharge > limits.max) {
        throw new Error('Aturan RDP: masukkan ID image dan biaya tambahan per 30 hari yang valid.');
      }
    }
    store.tx(() => {
      store.run(`INSERT INTO pricing_rules VALUES (?,?,?,?)
        ON CONFLICT(account_id,region,size) DO UPDATE SET price=excluded.price`, id, region, size, JSON.stringify(rule));
      accounts.audit(actor, 'pricing.set', id);
    });
  }

  async function priceDraft(actor, choice, monthlyCostIdr, basePrice, mode = 'manual') {
    await requireStaff(actor);
    if (!['manual','value','entry'].includes(mode)) throw new Error('Harga: pilihan harga tidak valid.');
    if (mode === 'entry' && !entrySize(choice.cpu, choice.ram)) throw new Error('Harga promo hanya untuk VPS 1 GB RAM dan 1 core.');
    if (mode !== 'manual') basePrice = Math.max(ENTRY_PRICE, Math.ceil(monthlyCostIdr * 105 / 100000) * 1000);
    if (!Number.isSafeInteger(monthlyCostIdr) || monthlyCostIdr <= 0 || !Number.isSafeInteger(basePrice) ||
        basePrice < Math.max(monthlyCostIdr, 5000)) throw new Error('Harga SUBSLOW harus minimal sama dengan modal dan minimal Rp5.000.');
    const old = findRule(choice.accountId, choice.region, choice.size);
    const rule = { margin: 0, regionAdjustment: 0, operations: 0, minimum: 0, promo: 0, ...old,
      monthlyCostIdr, basePrice, network: choice.network, firewall: choice.firewall,
      ...(mode !== 'manual' ? { promo: 0, margin: 0, operations: 0, regionAdjustment: 0, minimum: 0, multiplier: 100, guided: true } : {}),
      entryPromo: mode === 'entry' };
    const { monthlyUsd, fx, ...updated } = rule;
    const amounts = Object.fromEntries(Object.keys(TIERS).map(t => [t, quote(updated, t, 30)]));
    const outsideQris = amount => amount < limits.min || amount > limits.max;
    if (mode === 'entry' && Object.values(amounts).some(outsideQris)) {
      throw new Error('Harga promo Rp5.000 atau salah satu tier berada di luar batas QRIS.');
    }
    if (Object.values(amounts).every(outsideQris)) {
      throw new Error('Harga di luar batas nominal QRIS untuk semua tier.');
    }
    return { choice, rule: updated, amounts, previous: JSON.stringify(old) };
  }

  async function rdpPriceDraft(actor, choice, surcharge) {
    await requireStaff(actor);
    const old = findRule(choice.accountId, choice.region, choice.size);
    if (!old) throw new Error('Harga VPS dasar harus disimpan sebelum mengatur RDP.');
    if (!Number.isSafeInteger(surcharge) || surcharge < 0 || surcharge > limits.max) {
      throw new Error('Harga: masukkan biaya tambahan RDP per 30 hari dalam rupiah.');
    }
    const rule = { ...old, rdpImage: choice.image, rdpSurcharge: surcharge };
    const amounts = Object.fromEntries(Object.keys(TIERS).map(t => [t, quote(rule, t, 30) + surcharge]));
    if (Object.values(amounts).every(amount => amount < limits.min || amount > limits.max)) {
      throw new Error('Harga RDP di luar batas nominal QRIS untuk semua tier.');
    }
    return { choice, rule, amounts, previous: JSON.stringify(old), rdpOnly: true };
  }

  async function savePriceDraft(actor, draft) {
    await requireStaff(actor);
    const { choice, rule, previous, rdpOnly } = draft;
    const [stock] = await accounts.inventory(choice.accountId, choice.region, true);
    const size = stock?.sizes?.find(s => s.name === choice.size);
    if (!stock || !available(stock) || !ruleReady(stock, rule) || !size ||
        (rule.entryPromo && !entrySize(size.cpu_cores, size.ram_mb)) ||
        (rdpOnly && !stock.images.some(img => img.id === rule.rdpImage && imageFits(img, size) && supportsDesktop(img, size)))) {
      throw new Error('Stok, jaringan, firewall, atau SSH key berubah. Buka ulang pengaturan harga.');
    }
    await requireStaff(actor);
    if (JSON.stringify(findRule(choice.accountId, choice.region, choice.size)) !== previous) {
      throw new Error('Aturan harga sudah berubah. Buka ulang pengaturan harga.');
    }
    setRule(actor, choice.accountId, choice.region, choice.size, rule);
  }

  async function catalog(tier, days, includeAll = false, product = 'vps', existingOrder = false,
    { showPaused = false, fresh = false } = {}) {
    const disabled = !existingOrder && !canSell(product);
    if (disabled && !showPaused) return { items: [], status: [], disabled: true };
    if (!['vps','rdp'].includes(product)) return { items: [], status: [] };
    const items = [], status = [], liveSizes = [];
    for (const account of accounts.all(0)) {
      if (account.provider !== 'civo') continue;
      for (const stock of await accounts.inventory(account.id, undefined, fresh)) {
        const detail = { account: account.id, region: stock.region, state: stock.state, reason: stock.reason,
          ready: 0, missingPrice: 0, invalidNetwork: 0, invalidAmount: 0 };
        status.push(detail);
        if (!available(stock)) continue;
        detail.missingFirewall = !pairsAvailable(stock);
        for (const size of stock.sizes) {
          const hardware = { provider:'civo', region:stock.region, size:size.name, cpu:size.cpu_cores, ram:size.ram_mb, storage:size.disk_gb };
          if (product === 'vps' && !detail.missingFirewall && stock.images.some(img => imageFits(img, size))) liveSizes.push(hardware);
          const rule = findRule(account.id, stock.region, size.name);
          if (!rule) { detail.missingPrice++; continue; }
          if (!ruleReady(stock, rule)) { detail.invalidNetwork++; continue; }
          let amount;
          try { amount = finalAmount(rule, tier, days, product, size); }
          catch { detail.invalidAmount++; continue; }
          if (!Number.isSafeInteger(amount) || amount <= 0 || (!wallet && (amount < limits.min || amount > limits.max))) {
            detail.invalidAmount++;
            continue;
          }
          for (const image of stock.images) {
            if (!imageFits(image, size)) continue;
            if (product === 'rdp' && !supportsOffer(rule, image, size)) continue;
            items.push({ ...hardware, accountId: account.id, image: image.id, os: image.name, imageSlug: image.slug,
              distribution: image.distribution, version: image.version, username: image.username,
              network: rule.network, firewall: rule.firewall, sshKey: product === 'rdp' ? null : rule.sshKey || null,
              ...(product === 'rdp' && { product }),
              tier, days, amount, state: stock.state, entryPromo: days === 30 && appliesEntryPromo(rule, product, size) });
            detail.ready++;
          }
        }
      }
    }
    const best = new Map();
    items.sort((a, b) => a.amount - b.amount || a.accountId.localeCompare(b.accountId));
    if (includeAll) return { items, status, disabled, liveSizes };
    for (const item of items) {
      const key = JSON.stringify([item.provider, item.region, item.size, item.image]);
      if (!best.has(key)) best.set(key, item);
    }
    return { items: [...best.values()], status, disabled, liveSizes };
  }

  async function inspectCatalog(actor) {
    await requireStaff(actor);
    return catalog('SUBSLOW', 30, true, 'vps', false, { showPaused: true, fresh: true });
  }

  async function validate(config, price) {
    const [stock] = await accounts.inventory(config.accountId, config.region, true);
    if (!stock || !['LIMITED', 'AVAILABLE'].includes(stock.state)) return false;
    const rule = findRule(config.accountId, config.region, config.size);
    const size = stock.sizes.find(s => s.name === config.size && s.cpu_cores === config.cpu &&
      s.ram_mb === config.ram && s.disk_gb === config.storage);
    const image = stock.images.find(i => i.id === config.image && !(Number.isSafeInteger(i.bytes) && i.bytes > config.storage * 1e9));
    if (config.staffProvision === true) return !price && staffSelectionAvailable(stock, config, size, image);
    const expectedKey = config.product === 'rdp' ? null : rule?.sshKey || null;
    return ruleReady(stock, rule) && rule.network === config.network && rule.firewall === config.firewall &&
      expectedKey === config.sshKey && size && image &&
      (config.product !== 'rdp' || supportsOffer(rule, image, size)) &&
      (!price || finalAmount(rule, config.tier, config.days, config.product, size) === config.amount);
  }

  function checkoutMethods(product, amount) {
    return {
      qris: canSell(product, 'qris') && Number.isSafeInteger(amount) && amount >= limits.min && amount <= limits.max,
      wallet: Boolean(wallet && canSell(product, 'wallet')),
    };
  }

  async function checkoutConfig(selection, hostname, id, rdpPublicKey, method) {
    const product = selection.product || 'vps';
    if (!canSell(product, method)) throw new Error('Penjualan dengan metode ini belum aktif.');
    if (product === 'rdp' && !rdp) throw new Error('Penjualan RDP belum aktif.');
    if ((selection.product && selection.product !== 'rdp') || Object.hasOwn(selection, 'staffProvision')) throw new Error('Pesanan: produk tidak valid.');
    if (!hostnameValid(hostname)) throw new Error('Hostname: 1–32 karakter, huruf kecil, angka atau tanda hubung.');
    if (!checkoutMethods(product, selection.amount)[method]) throw new Error('Pembayaran: metode atau nominal belum tersedia.');
    if (!await validate(selection, true)) throw new Error('Stok atau harga berubah. Buka katalog lagi.');
    return { ...selection, shortName: hostname, hostname: `${hostname}-${id.slice(0, 8)}`, tag: `apx-${id}`, paymentMethod: method,
      ...(selection.product === 'rdp' && { rdpBuyerKey: buyerKey(rdpPublicKey) }) };
  }

  const existingCheckout = (customer, id) => ({ order: myOrder(customer, id), payment: payment(id) });

  async function invoice(customer, id, selection, hostname, rdpPublicKey) {
    if (order(id)) return existingCheckout(customer, id);
    const config = await checkoutConfig(selection, hostname, id, rdpPublicKey, 'qris');
    const reference = `APX-VPS-${id}`;
    const inserted = store.tx(() => {
      if (order(id)) return false;
      if (!canSell(selection.product || 'vps', 'qris')) throw new Error('Penjualan produk ini baru saja dinonaktifkan.');
      store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)',
        id, customer, config.accountId, JSON.stringify(config), config.amount, 'invoice_creating', now(), null, now());
      store.run('INSERT INTO payments(order_id,reference) VALUES (?,?)', id, reference);
      return true;
    });
    if (!inserted) return { order: myOrder(customer, id), payment: payment(id) };
    let remote;
    try {
      remote = await gateway.createQris({ orderId: reference, amount: config.amount, strict: true });
      if (remote.orderId !== reference || remote.amount !== config.amount || !Number.isSafeInteger(remote.payableAmount) ||
          remote.payableAmount < config.amount || !Number.isFinite(Date.parse(remote.expiresAt))) throw new Error('Invoice mismatch');
      const qr = typeof remote.qrisPayload === 'string' && remote.qrisPayload.length <= 4096 ? remote.qrisPayload : null;
      const fallback = remote.qrisUrl || remote.payUrl ? { qrisUrl: remote.qrisUrl, payUrl: remote.payUrl } : null;
      const checkout = qr || fallback ? JSON.stringify({ qrisPayload: qr, ...fallback }) : null;
      store.tx(() => {
        store.run('UPDATE payments SET payable=?,expires_at=?,qr_envelope=? WHERE order_id=?',
          remote.payableAmount, remote.expiresAt, checkout ? vault.seal(checkout, `cloud-qr:${id}`) : null, id);
        change(id, 'invoice_creating', 'pending');
      });
    } catch {
      change(id, 'invoice_creating', 'invoice_unknown');
      accounts.audit(customer, 'invoice.create', id, 'unverified');
      return { order: myOrder(customer, id), payment: payment(id) };
    }
    let photo;
    try { photo = await qrPhoto(customer, id); } catch { /* invoice remains stored and can still be checked */ }
    return { order: myOrder(customer, id), payment: payment(id), photo };
  }

  function qrDetails(customer, id) {
    const row = myOrder(customer, id);
    const p = payment(id);
    if (row.state !== 'pending' || !p?.qr_envelope || Date.parse(p.expires_at) <= now()) return null;
    const payload = vault.open(p.qr_envelope, `cloud-qr:${id}`);
    return payload.startsWith('{') ? JSON.parse(payload) : { qrisPayload: payload };
  }

  async function qrPhoto(customer, id) {
    const details = qrDetails(customer, id);
    return details && gateway.getQrPhoto(details);
  }

  function markPaid(row, p, expected) {
    return store.tx(() => {
      const t = now();
      if (!store.run("UPDATE orders SET state='paid',paid_at=?,updated_at=? WHERE id=? AND state=?", t, t, row.id, expected)) return false;
      const receipt = purchaseReceipt({ ...row, paid_at: t }, p);
      if (receipt) store.run(`INSERT INTO order_notices(order_id,kind,payload,created_at,next_at)
        VALUES (?,'receipt',?,?,?)`, row.id, JSON.stringify(receipt), t, t);
      return true;
    });
  }

  async function finishWallet(customer, id) {
    const row = myOrder(customer, id);
    if (!wallet || row.config.paymentMethod !== 'wallet') return row;
    if (row.state === 'wallet_pending') {
      const p = payment(id);
      if (p?.payable !== row.amount) throw new Error('Pembayaran: nominal saldo tidak cocok.');
      const result = await wallet.charge(customer, id, row.amount);
      if (result.ok) markPaid(row, p, 'wallet_pending');
      else change(id, 'wallet_pending', 'wallet_declined');
    } else if (row.state === 'wallet_refunding') {
      const result = await wallet.refund(customer, id, row.amount);
      if (result.ok) store.tx(() => {
        if (change(id, 'wallet_refunding', 'refunded')) {
          store.run('INSERT INTO refunds VALUES (?,?,?)', id, 'WALLET-REFUND-' + id, now());
          accounts.audit(customer, 'payment.wallet_refunded', id);
        }
      });
    }
    return order(id);
  }

  async function payWallet(customer, id, selection, hostname, rdpPublicKey) {
    const current = order(id);
    if (current) return finishWallet(customer, id);
    const config = await checkoutConfig(selection, hostname, id, rdpPublicKey, 'wallet');
    store.tx(() => {
      if (order(id)) return;
      if (!canSell(selection.product || 'vps', 'wallet')) throw new Error('Penjualan produk ini baru saja dinonaktifkan.');
      store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)',
        id, customer, config.accountId, JSON.stringify(config), config.amount, 'wallet_pending', now(), null, now());
      store.run('INSERT INTO payments(order_id,reference,payable) VALUES (?,?,?)', id, 'WALLET-' + id, config.amount);
    });
    return finishWallet(customer, id);
  }

  async function refundWallet(customer, id) {
    const row = myOrder(customer, id);
    if (!wallet || row.config.paymentMethod !== 'wallet' || row.paid_at == null ||
        !['stock_review','wallet_refunding','refunded'].includes(row.state)) throw new Error('Pesanan tidak memenuhi syarat pengembalian saldo.');
    if (row.state === 'stock_review' && !change(id, 'stock_review', 'wallet_refunding')) {
      throw new Error('Pesanan berubah. Silakan periksa status.');
    }
    return finishWallet(customer, id);
  }

  const checking = new Map();
  async function sync(id, customer) {
    const row = customer == null ? order(id) : myOrder(customer, id);
    if (!row || !['pending', 'payment_review'].includes(row.state)) return { order: row, changed: false };
    if (checking.has(id)) return { ...await checking.get(id), changed: false };
    const work = verifyStatus(row);
    checking.set(id, work);
    try { return await work; } finally { checking.delete(id); }
  }

  async function verifyStatus(row) {
    const { id } = row;
    const p = payment(id);
    if (!p?.reference) return { order: row, changed: false };
    if (row.state === 'payment_review') store.run("UPDATE orders SET updated_at=? WHERE id=? AND state='payment_review'", now(), id);
    const result = await gateway.checkStatus({ orderId: p.reference, strict: true });
    if (result.paid === true) {
      if (verifiedPayment(result, {reference: p.reference, payable: p.payable, amount: row.amount})) return { changed: markPaid(row, p, row.state), order: order(id) };
      const changed = change(id, 'pending', 'payment_review') === 1;
      if (changed) accounts.audit(row.customer, 'payment.verify', id, 'mismatch');
      return { order: order(id), changed };
    }
    if (row.state === 'pending' && ['expired', 'cancelled', 'canceled', 'failed', 'void'].includes(result.status)) {
      const changed = change(id, 'pending', 'expired') === 1;
      return { order: order(id), changed };
    }
    store.run("UPDATE orders SET updated_at=? WHERE id=? AND state='pending'", now(), id);
    return { order: order(id), changed: false };
  }

  function recordRefund(actor, id, reference) {
    if (!/^[\w./-]{4,100}$/.test(reference)) throw new Error('Pesanan: nomor referensi refund tidak valid.');
    return store.tx(() => {
      const row = order(id);
      if (!row?.paid_at || row.config.paymentMethod === 'wallet' || !['paid', 'stock_review'].includes(row.state) || !change(id, row.state, 'refunded')) {
        throw new Error('Pesanan tidak memenuhi syarat pencatatan refund.');
      }
      store.run('INSERT INTO refunds VALUES (?,?,?)', id, reference, now());
      accounts.audit(actor, 'payment.refund_recorded', id);
      return order(id);
    });
  }

  async function alternatives(customer, id) {
    const row = myOrder(customer, id);
    if (isStaffOrder(row) || row.state !== 'stock_review' || row.paid_at == null) return [];
    const current = row.config;
    const { items } = await catalog(current.tier, current.days, true, current.product || 'vps', true);
    return items.filter(item => item.amount === row.amount && (item.accountId !== row.account_id ||
      item.region !== current.region || item.size !== current.size || item.image !== current.image));
  }

  async function chooseAlternative(customer, id, selection) {
    const initial = myOrder(customer, id);
    if (isStaffOrder(initial) || Object.hasOwn(selection, 'staffProvision') ||
        initial.state !== 'stock_review' || selection.amount !== initial.amount ||
        selection.tier !== initial.config.tier || selection.days !== initial.config.days ||
        selection.product !== initial.config.product || !await validate(selection, true)) {
      throw new Error('Stok atau harga alternatif berubah. Buka kembali pilihan.');
    }
    return store.tx(() => {
      const row = myOrder(customer, id);
      if (row.state !== 'stock_review' || row.updated_at !== initial.updated_at) throw new Error('Pesanan berubah. Buka kembali.');
      const next = { ...selection, shortName: row.config.shortName, hostname: row.config.hostname, tag: row.config.tag,
        ...(row.config.product === 'rdp' && { rdpBuyerKey: row.config.rdpBuyerKey }),
        ...(row.config.paymentMethod && { paymentMethod: row.config.paymentMethod }) };
      store.run("UPDATE orders SET config=?,account_id=?,state='paid',updated_at=? WHERE id=?",
        JSON.stringify(next), next.accountId, now(), id);
      accounts.audit(customer, 'order.alternative_accepted', id);
      return order(id);
    });
  }

  function accountBusy(accountId) {
    return Boolean(store.get(`
      SELECT o.id FROM orders o
      JOIN cloud_accounts source ON source.id=o.account_id
      JOIN cloud_accounts requested ON requested.id=?
      WHERE source.provider=requested.provider
        AND COALESCE(json_extract(source.info, '$.account'), source.id) =
            COALESCE(json_extract(requested.info, '$.account'), requested.id)
        AND (o.state IN ('provisioning','uncertain') OR EXISTS (
          SELECT 1 FROM warranty_claims c WHERE c.order_id=o.id AND c.state IN ('replacing','uncertain')
        ))
      LIMIT 1`, accountId));
  }

  function capacityLock(id, accountId, expected) {
    return store.tx(() => !accountBusy(accountId) && change(id, expected, 'provisioning') === 1);
  }

  function activate(row, result, expected) {
    store.tx(() => {
      if (!change(row.id, expected, 'active')) return;
      const scope = `cloud-delivery:${row.id}`;
      store.run('INSERT INTO cloud_instances VALUES (?,?,?,?,?,?)', row.id, result.instance.id, row.account_id,
        row.config.region, JSON.stringify(result.instance), row.config.product !== 'rdp' && result.password ? vault.seal(result.password, scope) : null);
      if (row.config.product === 'rdp') rdp.attach(row.id, row.config.tag, result.instance.id);
      else watchInstance(store, row.id, result.instance.id, now());
      if (!isStaffOrder(row)) {
        const tier = TIERS[row.config.tier];
        store.run('INSERT INTO warranties VALUES (?,?,?)', row.id, now() + tier.days * DAY, tier.replacements);
      }
      accounts.audit(row.customer, 'instance.created', row.id);
    });
  }

  async function provision(customer, id, { automatic = false } = {}) {
    const row = myOrder(customer, id);
    const internal = isStaffOrder(row);
    if (internal) await requireStaff(customer);
    if ((automatic && (internal || row.state !== 'paid')) || (!internal && row.paid_at == null) ||
        !(internal ? ['staff_approved','stock_review'] : ['paid','stock_review']).includes(row.state)) return row;
    if (!capacityLock(id, row.account_id, row.state)) return order(id);
    let api, launch = row.config;
    try {
      if (await validate(row.config, false)) api = accounts.access(0, row.account_id, { management: true }).api;
      if (api && internal) await requireStaff(customer);
      if (api && row.config.product === 'rdp') launch = rdp.stage(id, row.config);
    } catch {
      api = null; // No provider create was attempted.
      accounts.audit(customer, 'instance.prepare', id, 'LOCAL_ERROR');
    }
    if (!api) {
      change(id, 'provisioning', 'stock_review');
      return order(id);
    }
    try {
      const result = await api.create(launch);
      activate(row, result, 'provisioning');
    } catch {
      change(id, 'provisioning', 'uncertain');
      accounts.audit(customer, 'instance.create', id, 'uncertain');
    }
    return order(id);
  }

  async function reconcile(actor, id) {
    const row = order(id);
    if (!row || !['uncertain', 'provisioning'].includes(row.state) || now() - row.updated_at < 120_000) {
      throw new Error('Pesanan belum bisa direkonsiliasi. Tunggu minimal dua menit.');
    }
    if (isStaffOrder(row)) await requireStaff(actor);
    const api = accounts.access(0, row.account_id, { management: true }).api;
    const matches = (await api.instances(row.config.region)).filter(i => i.hostname === row.config.hostname && i.tags.includes(row.config.tag));
    if (matches.length !== 1) return false;
    activate(row, { instance: matches[0] }, row.state);
    accounts.audit(actor, 'instance.reconcile', id);
    return true;
  }

  function warranty(id) {
    const row = store.get('SELECT * FROM warranties WHERE order_id=?', id);
    if (!row) return null;
    const { count } = store.get(`SELECT COUNT(*) AS count FROM replacements r JOIN warranty_claims c ON c.id=r.claim_id
      WHERE c.order_id=?`, id);
    return { ...row, remaining: row.allowance - count,
      claims: store.all(`SELECT c.*, w.verdict, w.provider_status, w.checked_at, w.next_at, w.automatic
        FROM warranty_claims c LEFT JOIN warranty_checks w ON w.claim_id=c.id
        WHERE c.order_id=? ORDER BY c.created_at DESC`, id) };
  }

  function claim(customer, id, reason, { automatic = false } = {}) {
    if (reason.length < 8 || reason.length > 500) throw new Error('Isi alasan (8–500 karakter).');
    return store.tx(() => {
      const row = myOrder(customer, id);
      const w = warranty(id);
      const vm = instance(id);
      if (!vm || row.state !== 'active' || row.paid_at == null || !w || w.expires_at <= now() || w.remaining < 1) {
        throw new Error('Pesanan tidak memenuhi syarat garansi.');
      }
      if (w.claims.some(c => ['pending','approved','replacing','uncertain'].includes(c.state))) {
        throw new Error('Klaim masih terbuka untuk VPS ini.');
      }
      const t = now();
      const claimId = randomUUID();
      store.run('INSERT INTO warranty_claims VALUES (?,?,?,?,?)', claimId, id, reason, 'pending', t);
      store.run("INSERT INTO warranty_checks VALUES (?,?,?,'unchecked',NULL,NULL,NULL,?)",
        claimId, vm.provider_id, Number(automatic), automatic ? t : null);
      accounts.audit(customer, 'warranty.claim', claimId);
      return claimId;
    });
  }

  const getClaim = id => store.get('SELECT * FROM warranty_claims WHERE id=?', id);
  const getCheck = id => store.get('SELECT * FROM warranty_checks WHERE claim_id=?', id);
  const changes = (id, verdict, status, checked, first, next) => store.run(`UPDATE warranty_checks
    SET verdict=?,provider_status=?,checked_at=?,first_fault_at=?,next_at=? WHERE claim_id=?`,
  verdict, status, checked, first, next, id);

  async function warrantyStatus(row, vm) {
    try {
      const api = accounts.access(0, vm.account_id, { management: true }).api;
      const details = await api.details(vm.provider_id, vm.region);
      const status = typeof details?.status === 'string' ? details.status.trim().toUpperCase() : '';
      if (details?.id !== vm.provider_id || !/^[A-Z0-9_-]{1,32}$/.test(status)) {
        return { verdict: 'unknown', status: null };
      }
      if (['ERROR','FAILED'].includes(status)) {
        const stoppedRecently = store.get(`SELECT at FROM audit_logs WHERE subject=? AND action='instance.stop'
          AND outcome='ok' AND at>? LIMIT 1`, row.id, now() - 15 * 60_000);
        return { verdict: stoppedRecently ? 'stopped' : 'fault', status };
      }
      if (['STOPPED','SHUTOFF','OFF','POWERED_OFF'].includes(status)) return { verdict: 'stopped', status };
      return { verdict: ['ACTIVE','RUNNING'].includes(status) ? 'running' : 'transition', status };
    } catch { return { verdict: 'unknown', status: null }; }
  }

  async function observeClaim(claimId) {
    const claimRow = getClaim(claimId);
    const checked = getCheck(claimId);
    if (!claimRow || !checked || !['pending','approved'].includes(claimRow.state)) return checked;
    if (checked.checked_at != null && now() - checked.checked_at < 30_000) return checked;
    const row = order(claimRow.order_id);
    const vm = row && instance(row.id);
    if (!vm || row.state !== 'active' || vm.provider_id !== checked.provider_id) {
      changes(claimId, 'unknown', null, now(), null, null);
      return getCheck(claimId);
    }
    const evidence = await warrantyStatus(row, vm);
    store.tx(() => {
      if (getClaim(claimId)?.state !== claimRow.state || getCheck(claimId).checked_at !== checked.checked_at ||
          instance(row.id)?.provider_id !== vm.provider_id || order(row.id)?.state !== 'active') return;
      const t = now();
      const first = evidence.verdict === 'fault' ? checked.first_fault_at ?? t : null;
      const due = checked.automatic && first != null;
      const verified = due && t - first >= WARRANTY_RECHECK_MS;
      changes(claimId, evidence.verdict, evidence.status, t, first, due ? Math.max(t, first + WARRANTY_RECHECK_MS) : null);
      if (verified && store.run("UPDATE warranty_claims SET state='approved' WHERE id=? AND state='pending'", claimId)) {
        accounts.audit(row.customer, 'warranty.auto_approved', claimId, evidence.status);
      } else if (!due && checked.automatic && claimRow.state === 'approved') {
        store.run("UPDATE warranty_claims SET state='pending' WHERE id=? AND state='approved'", claimId);
      }
    });
    return getCheck(claimId);
  }

  async function checkWarranty(actor, id) {
    const c = getClaim(id);
    if (!c) throw new Error('Klaim tidak ditemukan.');
    const row = order(c.order_id);
    if (row.customer !== actor) await requireStaff(actor);
    const checked = await observeClaim(id);
    return { ...checked, order_id: row.id, state: getClaim(id).state };
  }

  async function review(actor, claimId, approve) {
    await requireStaff(actor);
    const claimRow = getClaim(claimId);
    if (!claimRow) throw new Error('Klaim tidak ditemukan.');
    const row = order(claimRow.order_id);
    const vm = instance(row.id);
    let evidence;
    if (approve && claimRow.state === 'pending') {
      if (!vm || row.state !== 'active') throw new Error('VPS belum tersedia untuk pemeriksaan.');
      evidence = await warrantyStatus(row, vm);
      if (!['fault','stopped'].includes(evidence.verdict)) {
        store.tx(() => {
          if (getClaim(claimId)?.state === 'pending' && instance(row.id)?.provider_id === vm.provider_id && getCheck(claimId)) {
            changes(claimId, evidence.verdict, evidence.status, now(), null, null);
          }
        });
        throw new Error('Klaim belum bisa disetujui: Civo belum mengonfirmasi VPS gagal atau berhenti.');
      }
      await requireStaff(actor);
    }
    const state = approve ? 'approved' : 'rejected';
    store.tx(() => {
      if (approve && (evidence && instance(row.id)?.provider_id !== vm.provider_id || order(row.id)?.state !== 'active')) {
        throw new Error('VPS berubah selama pemeriksaan. Cek ulang klaim.');
      }
      if (!store.run("UPDATE warranty_claims SET state=? WHERE id=? AND state='pending'", state, claimId)) return;
      if (getCheck(claimId)) {
        store.run('UPDATE warranty_checks SET automatic=0,next_at=NULL WHERE claim_id=?', claimId);
        if (evidence) changes(claimId, evidence.verdict, evidence.status, now(), null, null);
      }
      accounts.audit(actor, 'warranty.' + state, claimId);
    });
    return { customer: row.customer, orderId: row.id,
      state: store.get('SELECT state FROM warranty_claims WHERE id=?', claimId).state };
  }

  function saveReplacement(row, claimId, previous, result, expected = 'replacing') {
    return store.tx(() => {
      if (!store.run("UPDATE warranty_claims SET state='completed' WHERE id=? AND state=?", claimId, expected)) return false;
      store.run('INSERT INTO replacements VALUES (?,?,?,?)', claimId, previous.provider_id, result.instance.id, now());
      store.run('UPDATE cloud_instances SET provider_id=?,details=?,delivery=? WHERE order_id=?',
        result.instance.id, JSON.stringify(result.instance),
        row.config.product !== 'rdp' && result.password ? vault.seal(result.password, `cloud-delivery:${row.id}`) : null, row.id);
      if (row.config.product === 'rdp') rdp.attach(row.id, `apx-r-${claimId}`, result.instance.id);
      else watchInstance(store, row.id, result.instance.id, now());
      return true;
    });
  }

  async function replaceClaim(actor, claimId, automatic = false) {
    const c = getClaim(claimId);
    if (!c || c.state !== 'approved') throw new Error('Klaim belum disetujui.');
    const row = order(c.order_id);
    const previous = instance(row.id);
    const checked = getCheck(claimId);
    if (automatic && (!checked?.automatic || checked.provider_id !== previous?.provider_id ||
      checked.verdict !== 'fault' || checked.first_fault_at == null || now() - checked.first_fault_at < WARRANTY_RECHECK_MS)) {
      throw new Error('Klaim perlu pemeriksaan kedua di Civo.');
    }
    const config = { ...row.config, hostname: `${row.config.shortName}-r-${claimId.slice(0, 8)}`, tag: `apx-r-${claimId}` };
    const locked = store.tx(() => {
      if (locksApp(store, row.id) || !previous || instance(row.id)?.provider_id !== previous.provider_id || order(row.id).state !== 'active' ||
          warranty(row.id).remaining < 1 || accountBusy(row.account_id)) return false;
      return store.run("UPDATE warranty_claims SET state='replacing',created_at=? WHERE id=? AND state='approved'", now(), claimId) === 1;
    });
    if (!locked) throw new Error('Akun sedang memproses operasi lain.');
    let api, launch = config;
    try {
      if (await validate(config, false)) api = accounts.access(0, row.account_id, { management: true }).api;
      if (api) {
        const evidence = await warrantyStatus(row, previous);
        if (automatic ? evidence.verdict !== 'fault' : !['fault','stopped'].includes(evidence.verdict)) {
          store.tx(() => {
            store.run("UPDATE warranty_claims SET state='pending' WHERE id=? AND state='replacing'", claimId);
            if (checked) changes(claimId, evidence.verdict, evidence.status, now(), null, null);
          });
          return { customer: row.customer, orderId: row.id, state: 'status_review' };
        }
        if (!automatic) await requireStaff(actor);
      }
      if (api && config.product === 'rdp') launch = rdp.stage(row.id, config);
    } catch { api = null; /* no create occurred */ }
    if (!api) {
      store.run("UPDATE warranty_claims SET state='approved' WHERE id=? AND state='replacing'", claimId);
      if (checked) store.run('UPDATE warranty_checks SET next_at=NULL,automatic=0 WHERE claim_id=?', claimId);
      return { customer: row.customer, orderId: row.id, state: 'stock_review' };
    }
    let state;
    try {
      saveReplacement(row, claimId, previous, await api.create(launch));
      state = 'completed';
    } catch {
      store.run("UPDATE warranty_claims SET state='uncertain' WHERE id=? AND state='replacing'", claimId);
      state = 'uncertain';
    }
    accounts.audit(actor, 'warranty.replace', claimId, state);
    return { customer: row.customer, orderId: row.id, state };
  }

  async function replace(actor, claimId) {
    await requireStaff(actor);
    return replaceClaim(actor, claimId);
  }

  async function pollWarranty() {
    const due = store.all(`SELECT w.claim_id FROM warranty_checks w JOIN warranty_claims c ON c.id=w.claim_id
      WHERE w.automatic=1 AND w.next_at<=? AND c.state IN ('pending','approved') ORDER BY w.next_at LIMIT 4`, now());
    for (const { claim_id: id } of due) {
      try {
        if (getClaim(id)?.state === 'pending') await observeClaim(id);
        if (getClaim(id)?.state === 'approved') {
          await replaceClaim(0, id, true);
        }
      } catch {
        // Only pending/approved jobs can be retried; an ambiguous create stays locked in uncertain.
        store.run(`UPDATE warranty_checks SET next_at=? WHERE claim_id=? AND automatic=1
          AND EXISTS(SELECT 1 FROM warranty_claims WHERE id=? AND state IN ('pending','approved'))`,
        now() + WARRANTY_RECHECK_MS, id, id);
      }
    }
  }

  async function reconcileReplacement(actor, claimId) {
    await requireStaff(actor);
    const c = store.get('SELECT * FROM warranty_claims WHERE id=?', claimId);
    if (!c || !['replacing', 'uncertain'].includes(c.state) || now() - c.created_at < 120_000) return false;
    const row = order(c.order_id);
    const api = accounts.access(0, row.account_id, { management: true }).api;
    const matches = (await api.instances(row.config.region)).filter(i =>
      i.hostname === `${row.config.shortName}-r-${claimId.slice(0, 8)}` && i.tags.includes(`apx-r-${claimId}`));
    if (matches.length !== 1) return false;
    const changed = saveReplacement(row, claimId, instance(row.id), { instance: matches[0] }, c.state);
    if (changed) accounts.audit(actor, 'warranty.reconcile', claimId);
    return changed;
  }

  async function instanceAction(customer, id, action, value) {
    const row = myOrder(customer, id);
    if (isStaffOrder(row)) await requireStaff(customer);
    const record = instance(id);
    if (row.state !== 'active' || !record) throw new Error('VPS belum tersedia.');
    if (['tags', 'snapshot'].includes(action) && !/^[\w., -]{1,100}$/.test(value || '')) throw new Error('Nama atau tag tidak valid.');
    const api = accounts.access(0, record.account_id, { management: true }).api;
    if (action === 'details') return api.details(record.provider_id, record.region);
    if (['start','stop','reboot','delete'].includes(action) && locksApp(store, id)) {
      throw new Error('VPS sedang menjalankan instalasi atau menunggu pemeriksaan hasilnya.');
    }
    if (action === 'delete' && warranty(id)?.claims.some(c => ['pending', 'approved', 'replacing', 'uncertain'].includes(c.state))) {
      throw new Error('Selesaikan klaim sebelum menghapus VPS.');
    }
    if (action === 'delete' && !change(id, 'active', 'deleting')) throw new Error('VPS sedang diproses.');
    try {
      const result = await api.action(record.provider_id, record.region, action, value);
      if (action === 'delete') {
        store.run('UPDATE cloud_instances SET delivery=NULL WHERE order_id=?', id);
        if (row.config.product === 'rdp') rdp.revoke(id);
        change(id, 'deleting', 'deleted');
      }
      accounts.audit(customer, 'instance.' + action, id);
      return result;
    } catch (err) {
      if (action === 'delete') change(id, 'deleting', 'delete_review');
      accounts.audit(customer, 'instance.' + action, id, err.code || 'LOCAL_ERROR');
      throw err;
    }
  }

  function delivery(customer, id) {
    myOrder(customer, id);
    const row = instance(id);
    return row?.delivery && vault.open(row.delivery, `cloud-delivery:${id}`);
  }

  async function sendAccess(telegram, customer, id, { providerId, retry = false } = {}) {
    const row = myOrder(customer, id);
    if (isStaffOrder(row)) await requireStaff(customer);
    if (row.config.product === 'rdp' || row.state !== 'active' || (!isStaffOrder(row) && row.paid_at == null)) return 'missing';
    const target = instance(id);
    if (!target || (providerId && target.provider_id !== providerId)) return 'missing';
    const attempt = store.get('SELECT state,updated_at FROM cloud_access_sends WHERE order_id=? AND provider_id=?', id, target.provider_id);
    if (attempt?.state === 'sent') return 'already';
    if (attempt?.state === 'uncertain' && !retry) return 'uncertain';
    const inFlight = now() - 9 * 60_000;
    if (attempt?.state === 'sending' && (attempt.updated_at > inFlight || !retry)) {
      return attempt.updated_at > inFlight ? 'busy' : 'uncertain';
    }
    if (!telegram?.sendMessage) return 'blocked';
    const vm = await instanceAction(customer, id, 'details');
    if (vm.id !== target.provider_id || String(vm.status).toUpperCase() !== 'ACTIVE' || !isIP(vm.publicIp)) return 'waiting';
    if (isStaffOrder(row)) await requireStaff(customer);
    const claim = randomUUID();
    const record = store.tx(() => {
      const current = instance(id);
      if (current?.provider_id !== target.provider_id || order(id)?.state !== 'active') return null;
      if (!store.run(`INSERT INTO cloud_access_sends VALUES (?,?,'sending',?,?)
        ON CONFLICT(order_id,provider_id) DO UPDATE SET state='sending',claim=excluded.claim,updated_at=excluded.updated_at
        WHERE ?=1 AND (cloud_access_sends.state='uncertain' OR
          (cloud_access_sends.state='sending' AND cloud_access_sends.updated_at<=?))`,
      id, target.provider_id, claim, now(), Number(retry), inFlight)) return null;
      return current;
    });
    if (!record) return 'busy';
    const release = () => store.run('DELETE FROM cloud_access_sends WHERE order_id=? AND provider_id=? AND claim=?',
      id, target.provider_id, claim);
    const setDelivery = state => store.run(`UPDATE cloud_access_sends SET state=?,updated_at=?
      WHERE order_id=? AND provider_id=? AND claim=?`, state, now(), id, target.provider_id, claim);
    try {
      const password = record.delivery ? vault.open(record.delivery, `cloud-delivery:${id}`) : null;
      const readUser = vm.username || row.config.username || 'civo';
      await telegram.sendMessage(customer, [
        '🔐 VPS aktif · akses APXID', vm.hostname || row.config.hostname, `IP publik: ${vm.publicIp}`,
        `OS: ${row.config.os}`, `Pengguna SSH: ${readUser}`,
        password ? `Password awal: ${password}\nSimpan secara pribadi dan ganti setelah login.` : row.config.sshKey ?
          'Masuk menggunakan kunci SSH yang terpasang pada VPS.' : 'Sandi awal tidak tersedia. Hubungi bantuan untuk pemulihan akses.',
      ].join('\n'), { protect_content: true, reply_markup: {
        inline_keyboard: [[{ text: 'Kelola VPS', callback_data: 'ec:vps:' + id }]],
      } });
    } catch (error) {
      const code = error?.response?.error_code;
      if ([400, 403, 429].includes(code)) {
        release();
        return code === 429 ? 'busy' : 'blocked';
      }
      // An unacknowledged send may have reached Telegram. Only an explicit user retry can repeat it.
      setDelivery('uncertain');
      return 'uncertain';
    }
    store.tx(() => {
      if (setDelivery('sent')) {
        store.run('UPDATE cloud_instances SET delivery=NULL WHERE order_id=? AND provider_id=?', id, target.provider_id);
      }
    });
    return 'sent';
  }

  return { catalog, inspectCatalog, staffCatalog, createStaffOrder, setRule, priceDraft, rdpPriceDraft, savePriceDraft,
    invoice, checkoutMethods, payWallet, finishWallet, refundWallet, qrPhoto, qrDetails, payment, order, myOrder, sync, recordRefund, alternatives, chooseAlternative,
    provision, reconcile, warranty, claim, checkWarranty, pollWarranty, review, replace,
    reconcileReplacement, instanceAction, delivery, sendAccess,
    clearDelivery: (customer, id) => {
      myOrder(customer, id);
      store.run('UPDATE cloud_instances SET delivery=NULL WHERE order_id=?', id);
    },
    orders: customer => store.all('SELECT * FROM orders WHERE customer=? ORDER BY created_at DESC LIMIT 50', customer).map(parse),
    reviewsDue: () => store.all(`SELECT id FROM orders WHERE state='payment_review' AND paid_at IS NULL
      AND updated_at<=? ORDER BY updated_at LIMIT 5`, now() - 10 * 60_000),
    walletPending: () => store.all("SELECT id,customer FROM orders WHERE state IN ('wallet_pending','wallet_refunding') ORDER BY updated_at LIMIT 12"),
    paidQueue: () => store.all("SELECT id,customer FROM orders WHERE state='paid' AND paid_at IS NOT NULL ORDER BY updated_at LIMIT 25"),
    pending: () => store.all("SELECT id FROM orders WHERE state='pending' ORDER BY updated_at LIMIT 50"),
    staffOrders: () => store.all('SELECT * FROM orders ORDER BY created_at DESC LIMIT 50').map(parse),
    claims: () => store.all(`SELECT c.*, w.verdict, w.provider_status, w.checked_at, w.next_at, w.automatic
      FROM warranty_claims c LEFT JOIN warranty_checks w ON w.claim_id=c.id ORDER BY c.created_at DESC LIMIT 50`),
    failed: () => store.all("SELECT * FROM orders WHERE state IN ('stock_review','payment_review','invoice_unknown','uncertain','provisioning','delete_review') ORDER BY updated_at LIMIT 50").map(parse),
  };
}

module.exports = { TIERS, DURATIONS, ENTRY_PRICE, entrySize, quote, createCommerce };
