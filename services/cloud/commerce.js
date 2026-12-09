'use strict';

const { randomUUID } = require('node:crypto');
const { purchaseReceipt } = require('./experience');
const { watchInstance } = require('./care');
const { buyerKey, supportsDesktop, supportsOffer } = require('./rdp');

const DAY = 86_400_000;
const TIERS = Object.freeze({
  SUBSLOW: { days: 1, replacements: 1, multiplier: 100 },
  MEDIUM: { days: 7, replacements: 2, multiplier: 125 },
  ULTRA: { days: 30, replacements: 3, multiplier: 160 },
});
const DURATIONS = [30, 60, 90];

function quote(rule, tier, days) {
  if (!Object.hasOwn(TIERS, tier) || !DURATIONS.includes(days)) throw new Error('Tier atau durasi tidak valid.');
  const { monthlyUsd, fx, margin, regionAdjustment, operations, minimum, promo, multiplier } = rule;
  if (![monthlyUsd, fx].every(n => Number.isFinite(n) && n > 0) ||
      ![margin, regionAdjustment, operations, minimum, promo].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (multiplier != null && (!Number.isSafeInteger(multiplier) || multiplier < 100))) throw new Error('Aturan harga tidak valid.');
  const cost = Math.ceil((monthlyUsd * fx + operations) * days / 30);
  const standard = Math.ceil((cost + regionAdjustment) * (100 + margin) * (multiplier ?? TIERS[tier].multiplier) / 10000);
  const result = Math.max(5000, minimum, promo || standard);
  if (!Number.isSafeInteger(result)) throw new Error('Harga terlalu besar.');
  return result;
}

function createCommerce({ store, accounts, gateway, vault, now = Date.now, limits = { min: 1, max: 1_000_000 },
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
  const ruleReady = (stock, rule) => rule && stock.networks.some(n => n.id === rule.network) &&
    stock.firewalls.some(f => f.id === rule.firewall && f.network === rule.network) &&
    (!rule.sshKey || stock.keys.some(k => k.id === rule.sshKey));
  const finalAmount = (rule, tier, days, product) =>
    quote(rule, tier, days) + (product === 'rdp' ? rule.rdpSurcharge * (days / 30) : 0);
  const hostnameValid = name => /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(name);
  const isStaffOrder = row => row.config.staffProvision === true;
  async function requireStaff(actor) {
    if (!await isStaff(actor)) throw new Error('Akses khusus Admin atau Owner.');
  }
  const imageFits = (image, size) => !(Number.isSafeInteger(image.bytes) && image.bytes > size.disk_gb * 1e9);

  async function staffCatalog(actor, product, accountId) {
    await requireStaff(actor);
    if (!['vps','rdp'].includes(product)) throw new Error('Pesanan: jenis desktop tidak valid.');
    const rows = accounts.all(0).filter(a => a.provider === 'civo' && a.enabled && a.health !== 'invalid');
    if (!accountId) return rows.map(a => ({ id: a.id, name: a.name }));
    if (!rows.some(a => a.id === accountId)) return [];
    const stocks = await accounts.inventory(accountId);
    return stocks.filter(s => ['AVAILABLE','LIMITED'].includes(s.state) &&
      s.networks.some(n => s.firewalls.some(f => f.network === n.id))).map(s => ({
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
    return ['AVAILABLE','LIMITED'].includes(stock.state) && size && image && !config.sshKey &&
      stock.networks.some(n => n.id === config.network) &&
      stock.firewalls.some(f => f.id === config.firewall && f.network === config.network) &&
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

  async function catalog(tier, days, includeAll = false, product = 'vps', existingOrder = false) {
    if (!existingOrder && !canSell(product)) return { items: [], status: [], disabled: true };
    if (!['vps','rdp'].includes(product)) return { items: [], status: [] };
    const items = [], status = [];
    for (const account of accounts.all(0)) {
      if (account.provider !== 'civo') continue;
      for (const stock of await accounts.inventory(account.id)) {
        status.push({ account: account.id, region: stock.region, state: stock.state });
        if (!['LIMITED', 'AVAILABLE'].includes(stock.state)) continue;
        for (const size of stock.sizes) {
          const rule = findRule(account.id, stock.region, size.name);
          if (!ruleReady(stock, rule)) continue;
          for (const image of stock.images) {
            if (Number.isSafeInteger(image.bytes) && image.bytes > size.disk_gb * 1e9) continue;
            if (product === 'rdp' && !supportsOffer(rule, image, size)) continue;
            const amount = finalAmount(rule, tier, days, product);
            if (!Number.isSafeInteger(amount) || amount < limits.min || amount > limits.max) continue;
            items.push({ accountId: account.id, provider: 'civo', region: stock.region, image: image.id,
              os: image.name, size: size.name, cpu: size.cpu_cores, ram: size.ram_mb, storage: size.disk_gb,
              network: rule.network, firewall: rule.firewall, sshKey: product === 'rdp' ? null : rule.sshKey || null,
              ...(product === 'rdp' && { product }),
              tier, days, amount, state: stock.state });
          }
        }
      }
    }
    const best = new Map();
    items.sort((a, b) => a.amount - b.amount || a.accountId.localeCompare(b.accountId));
    if (includeAll) return { items, status };
    for (const item of items) {
      const key = JSON.stringify([item.provider, item.region, item.size, item.image]);
      if (!best.has(key)) best.set(key, item);
    }
    return { items: [...best.values()], status };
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
      (!price || finalAmount(rule, config.tier, config.days, config.product) === config.amount);
  }

  async function invoice(customer, id, selection, hostname, rdpPublicKey) {
    if (!canSell('vps')) throw new Error('Penjualan VPS belum aktif.');
    if (selection.product === 'rdp' && (!canSell('rdp') || !rdp)) throw new Error('Penjualan RDP belum aktif.');
    if ((selection.product && selection.product !== 'rdp') || Object.hasOwn(selection, 'staffProvision')) throw new Error('Pesanan: produk tidak valid.');
    if (!hostnameValid(hostname)) throw new Error('Hostname: 1–32 karakter, huruf kecil, angka atau tanda hubung.');
    if (order(id)) return { order: myOrder(customer, id), payment: payment(id) };
    if (!await validate(selection, true)) throw new Error('Stok atau harga berubah. Buka katalog lagi.');
    const config = { ...selection, shortName: hostname, hostname: `${hostname}-${id.slice(0, 8)}`, tag: `apx-${id}`,
      ...(selection.product === 'rdp' && { rdpBuyerKey: buyerKey(rdpPublicKey) }) };
    const reference = `APX-VPS-${id}`;
    const inserted = store.tx(() => {
      if (order(id)) return false;
      if (!canSell(selection.product || 'vps')) throw new Error('Penjualan produk ini baru saja dinonaktifkan.');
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
      store.tx(() => {
        store.run('UPDATE payments SET payable=?,expires_at=?,qr_envelope=? WHERE order_id=?',
          remote.payableAmount, remote.expiresAt, qr ? vault.seal(qr, `cloud-qr:${id}`) : null, id);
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

  async function qrPhoto(customer, id) {
    const row = myOrder(customer, id);
    const p = payment(id);
    if (row.state !== 'pending' || !p?.qr_envelope || Date.parse(p.expires_at) <= now()) return null;
    return gateway.getQrPhoto({ qrisPayload: vault.open(p.qr_envelope, `cloud-qr:${id}`) });
  }

  async function sync(id, customer) {
    const row = customer == null ? order(id) : myOrder(customer, id);
    if (!row || row.state !== 'pending') return { order: row, changed: false };
    const p = payment(id);
    const result = await gateway.checkStatus({ orderId: p.reference, strict: true });
    if (result.paid === true) {
      const values = result.transaction;
      // Only accept the authenticated status response when it binds this exact invoice and amount.
      const rawAmount = values?.payable_amount ?? values?.amount;
      const paidAmount = typeof rawAmount === 'string' && /^\d+$/.test(rawAmount) ? Number(rawAmount) : rawAmount;
      if (values?.order_id !== p.reference || paidAmount !== p.payable) {
        const changed = change(id, 'pending', 'payment_review') === 1;
        if (changed) accounts.audit(row.customer, 'payment.verify', id, 'mismatch');
        return { order: order(id), changed };
      }
      const changed = store.tx(() => {
        const t = now();
        if (!store.run("UPDATE orders SET state='paid',paid_at=?,updated_at=? WHERE id=? AND state='pending'", t, t, id)) return false;
        const receipt = purchaseReceipt({ ...row, paid_at: t }, p);
        if (receipt) store.run(`INSERT INTO order_notices(order_id,kind,payload,created_at,next_at)
          VALUES (?,'receipt',?,?,?)`, id, JSON.stringify(receipt), t, t);
        return true;
      });
      return { order: order(id), changed };
    }
    if (['expired', 'cancelled', 'canceled', 'failed', 'void'].includes(result.status)) {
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
      if (!row?.paid_at || !['paid', 'stock_review'].includes(row.state) || !change(id, row.state, 'refunded')) {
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
        ...(row.config.product === 'rdp' && { rdpBuyerKey: row.config.rdpBuyerKey }) };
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

  async function provision(customer, id) {
    const row = myOrder(customer, id);
    const internal = isStaffOrder(row);
    if (internal) await requireStaff(customer);
    if ((!internal && row.paid_at == null) ||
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
      claims: store.all('SELECT * FROM warranty_claims WHERE order_id=? ORDER BY created_at DESC', id) };
  }

  function claim(customer, id, reason) {
    if (reason.length < 8 || reason.length > 500) throw new Error('Isi alasan (8–500 karakter).');
    return store.tx(() => {
      const row = myOrder(customer, id);
      const w = warranty(id);
      if (row.state !== 'active' || !w || w.expires_at <= now() || w.remaining < 1) throw new Error('Pesanan tidak memenuhi syarat garansi.');
      const claimId = randomUUID();
      store.run('INSERT INTO warranty_claims VALUES (?,?,?,?,?)', claimId, id, reason, 'pending', now());
      accounts.audit(customer, 'warranty.claim', claimId);
      return claimId;
    });
  }

  async function review(actor, claimId, approve) {
    const claimRow = store.get('SELECT * FROM warranty_claims WHERE id=?', claimId);
    if (!claimRow) throw new Error('Klaim tidak ditemukan.');
    const row = order(claimRow.order_id);
    const state = approve ? 'approved' : 'rejected';
    if (store.run("UPDATE warranty_claims SET state=? WHERE id=? AND state='pending'", state, claimId)) {
      accounts.audit(actor, 'warranty.' + state, claimId);
    }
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

  async function replace(actor, claimId) {
    const c = store.get('SELECT * FROM warranty_claims WHERE id=?', claimId);
    if (!c || c.state !== 'approved') throw new Error('Klaim belum disetujui.');
    const row = order(c.order_id);
    const previous = instance(row.id);
    const config = { ...row.config, hostname: `${row.config.shortName}-r-${claimId.slice(0, 8)}`, tag: `apx-r-${claimId}` };
    const locked = store.tx(() => {
      if (order(row.id).state !== 'active' || warranty(row.id).remaining < 1 || accountBusy(row.account_id)) return false;
      return store.run("UPDATE warranty_claims SET state='replacing',created_at=? WHERE id=? AND state='approved'", now(), claimId) === 1;
    });
    if (!locked) throw new Error('Akun sedang memproses operasi lain.');
    let api, launch = config;
    try {
      if (await validate(config, false)) api = accounts.access(0, row.account_id, { management: true }).api;
      if (api && config.product === 'rdp') launch = rdp.stage(row.id, config);
    } catch { api = null; /* no create occurred */ }
    if (!api) {
      store.run("UPDATE warranty_claims SET state='approved' WHERE id=? AND state='replacing'", claimId);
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

  async function reconcileReplacement(actor, claimId) {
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

  return { catalog, staffCatalog, createStaffOrder, setRule, invoice, qrPhoto, payment, order, myOrder, sync, recordRefund, alternatives, chooseAlternative,
    provision, reconcile, warranty, claim, review, replace,
    reconcileReplacement, instanceAction, delivery,
    clearDelivery: (customer, id) => {
      myOrder(customer, id);
      store.run('UPDATE cloud_instances SET delivery=NULL WHERE order_id=?', id);
    },
    orders: customer => store.all('SELECT * FROM orders WHERE customer=? ORDER BY created_at DESC LIMIT 50', customer).map(parse),
    pending: () => store.all("SELECT id FROM orders WHERE state='pending' ORDER BY updated_at LIMIT 50"),
    staffOrders: () => store.all('SELECT * FROM orders ORDER BY created_at DESC LIMIT 50').map(parse),
    claims: () => store.all('SELECT * FROM warranty_claims ORDER BY created_at DESC LIMIT 50'),
    failed: () => store.all("SELECT * FROM orders WHERE state IN ('stock_review','payment_review','invoice_unknown','uncertain','provisioning','delete_review') ORDER BY updated_at LIMIT 50").map(parse),
  };
}

module.exports = { TIERS, DURATIONS, quote, createCommerce };
