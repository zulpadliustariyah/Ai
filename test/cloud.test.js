'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { openStorage, vault } = require('../services/cloud/storage');
const { adapterFor } = require('../services/cloud/providers');
const { createAccounts } = require('../services/cloud/accounts');
const { createCommerce, quote } = require('../services/cloud/commerce');
const { createConfiguration } = require('../services/cloud/configuration');
const { createDNS, recordInput, propagation } = require('../services/cloud/dns');
const { createUI } = require('../commands/cloud');
const { createPanel } = require('../commands/cloud-panel');
const { resolveCredentialKey } = require('../services/cloud/setup');
const { createExperience, matchOffers, csvCell } = require('../services/cloud/experience');
const { createCare } = require('../services/cloud/care');
const { buyerKey, makeBootstrap, createRdp, publicIPv4, probeRdp } = require('../services/cloud/rdp');
const { utils, Server: SSHServer, Client: SSHClient } = require('ssh2');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { receiptData, renderReceipt, sendLegacyReceipt } = require('../services/receipts');
const gateway = require('../services/apexid');
const settings = require('../settings');
let sqliteReady = false;
try { sqliteReady = Boolean(require('node:sqlite').DatabaseSync); } catch { /* legacy Node runtime */ }
const sqliteTest = sqliteReady ? test : test.skip;

const rule = { monthlyUsd: 6, fx: 16_000, margin: 10, regionAdjustment: 0, operations: 2000,
  minimum: 0, promo: 0, network: 'net-a', firewall: 'fw-a' };

async function fixture(t) {
  const state = { creates: [], records: [], instances: [], status: 'pending', uncertain: false, quotaBroken: false, verified: true };
  const quota = { id: 'civo-account', instance_count_limit: 8, instance_count_usage: 1, cpu_core_limit: 16, cpu_core_usage: 1,
    ram_mb_limit: 16_384, ram_mb_usage: 1, disk_gb_limit: 512, disk_gb_usage: 1,
    public_ip_address_limit: 10, public_ip_address_usage: 1 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const p = url.pathname;
    let input;
    if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (chunks.length) input = JSON.parse(Buffer.concat(chunks));
    }
    let data;
    if (p === '/v2/regions') data = [{ code: 'TEST1', default: true, out_of_capacity: false, features: { iaas: true } }];
    else if (p === '/v2/quota') data = state.quotaBroken ? { ...quota, ram_mb_limit: null } : { ...quota, ...state.quota };
    else if (p === '/v2/sizes') data = state.sizes || [{ name: 'g3.small', selectable: true, cpu_cores: 2, ram_mb: 4096, disk_gb: 64 }];
    else if (p === '/v2/disk_images') data = state.images || [{ id: 'ubuntu', state: 'available', name: 'Ubuntu' }];
    else if (p === '/v2/networks') data = [{ id: 'net-a' }];
    else if (p === '/v2/firewalls') data = state.firewalls || [{ id: 'fw-a', network_id: 'net-a' }];
    else if (p === '/v2/sshkeys') data = [];
    else if (p === '/v2/instances' && req.method === 'POST') {
      state.creates.push(input);
      const instance = { id: 'instance-' + state.creates.length, hostname: input.hostname, tags: [input.tags], status: 'BUILDING',
        initial_password: 'fixture-password', public_ip: '192.0.2.10' };
      state.instances.push(instance);
      if (state.uncertain) { res.destroy(); return; }
      data = instance;
    } else if (p === '/v2/instances') data = { items: state.instances, pages: 1 };
    else if (p.startsWith('/v2/instances/') && req.method === 'GET') {
      const vm = state.instances.find(i => i.id === p.split('/').at(-1));
      if (vm && !state.detailsUnavailable) data = { ...vm, status: state.detailStatuses?.shift() || vm.status };
    }
    else if (p === '/client/v4/user/tokens/verify') data = { success: true, result: { status: 'active' } };
    else if (p === '/client/v4/zones') data = { success: true, result: [{ id: 'z1', name: 'example.test' }], result_info: { total_pages: 1 } };
    else if (p.startsWith('/client/v4/zones/z1/dns_records')) {
      if (req.method === 'GET') data = { success: true, result: state.records, result_info: { total_pages: 1 } };
      else {
        state.records.push({ id: 'r1', ...input });
        data = { success: true, result: state.records.at(-1) };
      }
    } else if (p === '/create-qris') {
      assert.equal(req.headers['x-api-key'], state.expectApiKey || 'fixture-gateway-key');
      state.invoices = (state.invoices || 0) + 1;
      state.invoice = { order_id: input.order_id, amount: input.amount, payable_amount: input.amount + 13,
        expires_at: new Date(Date.now() + 3600_000).toISOString(), qris_payload: 'fixture-qr-payload' };
      data = { success: true, data: state.invoice };
    } else if (p === '/check-payment') {
      assert.equal(req.headers['x-api-key'], state.expectApiKey || 'fixture-gateway-key');
      data = { success: true, paid: state.status === 'paid', status: state.status,
        transaction: { order_id: input.order_id, payable_amount: state.invoice.payable_amount + (state.verified ? 0 : 1) } };
    }
    if (!data) res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(data || {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const local = 'http://127.0.0.1:' + server.address().port;
  const adapter = (provider, token) => adapterFor(provider, token, (url, options) => fetch(local + url.pathname + url.search, options));
  const oldPayment = settings.payment;
  settings.payment = { ...oldPayment, enabled: true, apiKey: 'fixture-gateway-key', baseUrl: local };
  t.after(() => { settings.payment = oldPayment; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-suite-'));
  const filename = path.join(dir, 'commerce.sqlite');
  const key = randomBytes(32).toString('hex');
  const encryption = vault(key);
  const store = openStorage(filename);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let time = Date.now();
  const now = () => time;
  const accounts = createAccounts({ store, vault: encryption, adapter, now });
  const commerce = createCommerce({ store, vault: encryption, accounts, gateway, now, salesEnabled: true, isStaff: async id => id === 5 });
  async function add(owner, provider, name = 'Test') {
    const d = await accounts.validateDraft({ owner, provider, actor: 5, token: 'fixture-only-token' });
    accounts.save(owner, provider, name, d.sealed, d.info, d.id, 5);
    return d.id;
  }
  return { key, now, advance: ms => { time += ms; }, state, store, filename, accounts, commerce, add, gateway };
}

test('AES-GCM envelope, wrong record or key rejected, old key can decrypt after rotation', () => {
  const first = randomBytes(32).toString('hex');
  const second = randomBytes(32).toString('hex');
  const sealed = vault(first).seal('fixture-secret', 'account-A');
  assert(!sealed.includes('fixture-secret'));
  assert.throws(() => vault(first).open(sealed, 'account-B'));
  assert.throws(() => vault(second).open(sealed, 'account-A'));
  assert.equal(vault(second, first).open(sealed, 'account-A'), 'fixture-secret');
});

test('first admin visit creates one persistent private key and never replaces a lost key on an existing database', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cloud.sqlite');
  let staff = false;
  const ui = createUI({ db: { isAdmin: async () => staff },
    getSystem: opts => resolveCredentialKey(file, opts) ? {} : null });
  const visit = async (action, type = 'private') => {
    const messages = [];
    await ui.callback({ from: { id: 5 }, chat: { type }, callbackQuery: { data: 'ec:' + action },
      answerCbQuery: async () => {}, reply: async body => messages.push(body) });
    return messages.join('\n');
  };
  assert.match(await visit('admin'), /Akses khusus admin/);
  assert.equal(fs.existsSync(file + '.key'), false);
  staff = true;
  await visit('admin', 'group');
  await visit('home');
  assert.equal(fs.existsSync(file + '.key'), false);
  assert.match(await visit('admin'), /API, TOKEN & CLOUD/);
  const original = resolveCredentialKey(file);
  assert.match(original, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(file + '.key').mode & 0o777, 0o600);
  assert.equal(resolveCredentialKey(file, { initialize: true }), original);
  assert.throws(() => resolveCredentialKey(file, { initialize: true, configured: 'bad-key' }), /CLOUD_CREDENTIAL_KEY/);

  fs.writeFileSync(file, 'existing database fixture');
  fs.unlinkSync(file + '.key');
  assert.match(await visit('admin'), /Pulihkan CLOUD_CREDENTIAL_KEY asli/);
  assert.equal(fs.existsSync(file + '.key'), false);
  assert.equal(resolveCredentialKey(file, { configured: original }), original);
});

sqliteTest('Cloud Settings saves a masked QRIS key for the Owner and pauses sales without stranding a paid order', async t => {
  const { key, now, state, store, accounts, add, gateway, filename } = await fixture(t);
  const encryption = vault(key);
  const apiKey = 'fixture-managed-qr-key';
  let probes = 0;
  const options = {
    store, vault: encryption, audit: accounts.audit, isAdmin: async actor => [5,6].includes(actor), isOwner: async actor => actor === 5,
    probeKey: async token => { probes++; return token === apiKey; }, gatewayAvailable: () => true,
    defaults: {},
  };
  const cfg = createConfiguration(options);
  const cloudGateway = {
    createQris: opts => gateway.createQris({ ...opts, apiKey: cfg.apiKey() }),
    checkStatus: opts => gateway.checkStatus({ ...opts, apiKey: cfg.apiKey() }),
    getQrPhoto: gateway.getQrPhoto,
  };
  const commerce = createCommerce({ store, accounts, gateway: cloudGateway, vault: encryption, now, canSell: cfg.canSell });
  await assert.rejects(cfg.prepareGatewayKey(6,apiKey), /Akses khusus Owner/);
  assert.equal(probes, 0);
  await assert.rejects(cfg.prepareGatewayKey(5,'fixture-wrong-key'), /belum tervalidasi/);
  await assert.rejects(cfg.setSale(6,'vps',true), /siapkan koneksi QRIS/);
  const staged = await cfg.prepareGatewayKey(5,apiKey);
  assert(!JSON.stringify(staged).includes(apiKey));
  await assert.rejects(cfg.saveGatewayKey(6,staged), /Akses khusus Owner/);
  await cfg.saveGatewayKey(5,staged);
  assert.equal(cfg.gatewayStatus().source,'telegram');
  assert(!fs.readFileSync(filename).includes(apiKey));
  await assert.rejects(cfg.setSale(7,'vps',true), /Akses khusus/);
  await assert.rejects(cfg.setSale(6,'rdp',true), /aktifkan VPS terlebih dahulu/);
  await cfg.setSale(6,'vps',true);
  await cfg.setSale(6,'rdp',true);
  await cfg.setLinodeLimit(6,'25.50');
  assert.equal(createConfiguration(options).linodeLimit(), '25.50');
  assert.equal(createConfiguration(options).canSell('rdp'), true);
  state.expectApiKey = apiKey;
  const civo = await add(0,'civo');
  commerce.setRule(6,civo,'TEST1','g3.small',rule);
  const [offer] = (await commerce.catalog('SUBSLOW',30)).items;
  const id = randomUUID();
  const pendingReplacement = await cfg.prepareGatewayKey(5,apiKey);
  assert.equal((await commerce.invoice(7,id,offer,'cloud-settings')).order.state, 'pending');
  await assert.rejects(cfg.saveGatewayKey(5,pendingReplacement), /QRIS belum selesai/);
  await cfg.setSale(6,'vps',false);
  assert.equal(cfg.wanted('rdp'), false);
  assert.deepEqual((await commerce.catalog('SUBSLOW',30)).items, []);
  await assert.rejects(commerce.invoice(7,randomUUID(),offer,'no-new-sale'), /belum aktif/);
  state.status = 'paid';
  assert.equal((await commerce.sync(id,7)).order.state, 'paid');
  assert.equal((await commerce.provision(7,id)).state, 'active');
  assert.equal(state.invoices,1);
});

sqliteTest('private admin provisions VPS and Linux RDP without a payment while retaining stock, role, and duplicate guards', async t => {
  const { key, now, state, store, accounts, add, gateway } = await fixture(t);
  const account = await add(0, 'civo');
  const encryption = vault(key);
  const rdp = createRdp({ store, vault: encryption, now });
  let admin = 5;
  const commerce = createCommerce({ store, accounts, gateway, vault: encryption, now, rdp, isStaff: async id => id === admin });
  const experience = createExperience({ store, commerce, now });
  const choice = { product: 'vps', region: 'TEST1', accountId: account, image: 'ubuntu', size: 'g3.small',
    network: 'net-a', firewall: 'fw-a' };
  const id = randomUUID();
  await assert.rejects(commerce.staffCatalog(8,'vps'), /Akses khusus/);
  await assert.rejects(commerce.createStaffOrder(8,id,choice,'demo'), /Akses khusus/);
  assert.deepEqual(await commerce.staffCatalog(5,'vps'), [{ id: account, name: 'Test' }]);
  assert.equal((await commerce.staffCatalog(5,'vps',account))[0].region, 'TEST1');
  await assert.rejects(commerce.createStaffOrder(5,id,{ ...choice, firewall: 'wrong' },'demo'), /Stok atau firewall/);
  const approved = await commerce.createStaffOrder(5,id,choice,'demo');
  assert.equal(approved.state, 'staff_approved');
  assert.equal(approved.amount, 0);
  assert.equal(approved.paid_at, null);
  assert.equal(commerce.payment(id), undefined);
  admin = 10;
  await assert.rejects(commerce.provision(5,id), /Akses khusus/);
  admin = 5;
  state.quotaBroken = true;
  assert.equal((await commerce.provision(5,id)).state, 'stock_review');
  assert.equal(state.creates.length, 0);
  state.quotaBroken = false;
  await Promise.all([commerce.provision(5,id), commerce.provision(5,id)]);
  assert.equal(state.creates.length, 1);
  assert.equal(state.creates[0].template_id, 'ubuntu');
  assert.equal(state.creates[0].public_ip, 'create');
  assert.equal(commerce.myOrder(5,id).state, 'active');
  assert.equal(commerce.warranty(id), null);
  assert.throws(() => commerce.recordRefund(5,id,'ref-123'), /Pesanan/);
  assert.equal(state.invoices, undefined);
  assert.deepEqual(experience.orders(5,'paid'), []);
  assert.deepEqual(experience.expiring(5), []);
  await assert.rejects(commerce.instanceAction(8,id,'details'), /Pesanan/);

  state.images = [{ id:'noble', state:'available', name:'Ubuntu 24.04', distribution:'ubuntu', architecture:'amd64' }];
  const desktop = randomUUID();
  const publicKey = utils.generateKeyPairSync('ed25519').public;
  await commerce.createStaffOrder(5,desktop,{ ...choice, product: 'rdp', image:'noble' },'rdp',publicKey);
  const rdpOrder = await commerce.provision(5,desktop);
  assert.equal(rdpOrder.state, 'active', JSON.stringify(store.all('SELECT action,outcome FROM audit_logs ORDER BY id DESC LIMIT 6')));
  assert.match(state.creates[1].script, /apx-rdp-health/);
  assert.equal(commerce.payment(desktop), undefined);
});

sqliteTest('VPS opens with prices and specs, then offers OS; guided price and admin VPS use live Civo choices', async t => {
  const { key, now, state, store, accounts, add, gateway } = await fixture(t);
  const id = await add(0, 'civo', 'Demo Civo');
  state.images = [
    { id:'ubuntu', state:'available', name:'ubuntu-noble', distribution:'ubuntu', version:'24.04' },
    { id:'jammy', state:'available', name:'ubuntu-jammy', distribution:'ubuntu', version:'22.04' },
    { id:'debian', state:'available', name:'Debian 12', distribution:'debian', version:'12' },
  ];
  state.sizes = [
    { name:'g3.xsmall', selectable:true, cpu_cores:1, ram_mb:1024, disk_gb:25 },
    { name:'g3.small', selectable:true, cpu_cores:2, ram_mb:4096, disk_gb:64 },
    { name:'g3.high', selectable:true, cpu_cores:8, ram_mb:32768, disk_gb:200 },
  ];
  state.quota = { ram_mb_limit: 65536 };
  let selling = false;
  const db = { isAdmin: async uid => uid === 5 };
  const commerce = createCommerce({ store, accounts, gateway, vault: vault(key), now, isStaff: db.isAdmin, canSell: () => selling });
  const configuration = { canSell: () => selling, gatewayStatus: () => ({ ready: selling }) };
  const ui = createUI({ getSystem: () => ({ accounts, commerce, configuration }), db, now });
  let screen;
  const click = (uid, data) => ui.callback({ from:{ id:uid }, chat:{ type:'private' }, callbackQuery:{ data, message:{ text:'Previous' } },
    answerCbQuery:async()=>{}, reply:read, editMessageText:read });
  const enter = (uid,text) => ui.text({ from:{ id:uid }, chat:{ type:'private' }, message:{ text }, reply:read });
  const buttons = () => screen.opts.reply_markup.inline_keyboard.flat();
  const pick = (uid, label) => click(uid, buttons().find(b => label.test(b.text)).callback_data);
  async function read(text,opts) { screen={ text, opts }; }

  await click(5,'ec:catcheck');
  await pick(5,/Demo Civo/);
  assert.match(screen.text,/Belum ada harga: 3/);
  await click(5,'ec:pricepick');
  assert.match(screen.text,/Demo Civo · TEST1/);
  const planButton = buttons().find(b => /g3.small · 2 core · 4 GB RAM · 64 GB disk/.test(b.text));
  assert(planButton, 'the only account and region are skipped, specifications are the first choice');
  await click(5,planButton.callback_data);
  await enter(5,'100000 90000');
  assert.match(screen.text,/minimal sama dengan modal/);
  await enter(5,'100000 125000');
  assert.match(screen.text,/SUBSLOW: Rp125\.000/);
  assert.match(screen.text,/MEDIUM: Rp156\.250/);
  await pick(5,/Konfirmasi/);
  assert.match(screen.text,/Harga VPS tersimpan/);
  await click(7,'ec:tiers');
  assert.match(screen.text,/Rp125\.000 \/ 30 hari · 2 core · 4 GB RAM · 64 GB disk/);
  assert.match(screen.text,/3 pilihan OS/);
  assert.equal(buttons().filter(b => /Rp125\.000/.test(b.text)).length,1);
  await pick(7,/Pilih region/);
  await pick(7,/^TEST1$/);
  assert.match(screen.text,/Region: TEST1/);
  await pick(7,/Pilih RAM/);
  assert(buttons().some(b => b.text === '1 GB RAM'));
  await pick(7,/32 GB RAM/);
  assert.match(screen.text,/RAM: 32 GB/);
  await pick(7,/Ukuran Civo tanpa harga/);
  assert(buttons().some(b => /32 GB RAM/.test(b.text)));
  assert(!buttons().some(b => /Lanjut beli/.test(b.text)));
  await pick(7,/Kembali/);
  assert.match(screen.text,/RAM: 32 GB/);
  await pick(7,/RAM: 32 GB/);
  await pick(7,/4 GB RAM/);
  await pick(7,/Rp125\.000/);
  await pick(7,/Debian 12/);
  assert.match(screen.text,/Pembelian belum dibuka/);
  assert(!buttons().some(b => /^Lanjut beli$/.test(b.text)));
  assert.equal(state.invoices,undefined);

  selling=true;
  await click(7,'ec:tiers');
  await pick(7,/Rp125\.000/);
  await pick(7,/Ubuntu · 2 versi/);
  assert(buttons().some(b => /Ubuntu 22.04/.test(b.text)));
  await pick(7,/Ubuntu 24.04/);
  assert(buttons().some(b => /^Lanjut beli$/.test(b.text)));
  await pick(7,/Lanjut beli/);
  await enter(7,'pelanggan');
  assert.match(screen.text,/Rp125\.000 \+ biaya QRIS/);
  assert.match(screen.text,/Ubuntu 24.04/);
  await pick(7,/Kembali/);
  assert.match(screen.text,/Masukkan hostname/);
  const [selection] = (await commerce.catalog('SUBSLOW',30)).items;
  const order = await commerce.invoice(7,randomUUID(),selection,'pelanggan');
  assert.equal(order.order.state,'pending');
  assert.equal(state.creates.length,0);

  await click(5,'ec:staffcat:vps:' + id);
  assert.match(screen.text,/Rp0 di bot/);
  await pick(5,/g3.small/);
  await pick(5,/Debian 12/);
  await enter(5,'admin-vps');
  assert.match(screen.text,/Rp0 di bot/);
  assert.match(screen.text,/64 GB disk/);
  await pick(5,/Konfirmasi/);
  assert.equal(state.invoices,1);
  assert.equal(state.creates.length,1);
  assert.equal(state.creates[0].template_id,'debian');

  state.firewalls=[];
  const check=await commerce.inspectCatalog(5);
  assert.equal(check.items.length,0);
  assert.equal(check.status[0].missingFirewall,true);
  assert.equal(check.status[0].invalidNetwork,1);
  await assert.rejects(commerce.inspectCatalog(7),/Akses khusus/);
});

test('text input and callbacks update one Cloud panel, with replacement only for a media transition', async () => {
  const panel = createPanel(() => 100);
  const calls = [];
  const tg = {
    editMessageText: async (...args) => calls.push(['edit text', ...args]),
    editMessageMedia: async (...args) => calls.push(['edit media', ...args]),
    deleteMessage: async (...args) => calls.push(['delete', ...args]),
  };
  const ctx = { from:{ id:7 }, chat:{ id:7, type:'private' }, telegram:tg,
    callbackQuery:{ message:{ message_id:16, text:'Cloud Store' } },
    reply: async text => { calls.push(['send text', text]); return {message_id:17}; } };
  await panel.text(ctx,'Pilih RAM',{});
  await panel.text({ ...ctx, callbackQuery:undefined },'Pilih OS',{});
  await panel.photo(ctx,{source:Buffer.from('fixture')},{caption:'QRIS'});
  await panel.text(ctx,'Pesanan dibayar',{});
  await panel.text({ ...ctx, callbackQuery:{message:{message_id:88, has_protected_content:true, text:'Akses'} } },'Info VPS',{});
  assert.deepEqual(calls.map(c => [c[0],c[2]]), [
    ['edit text',16],['edit text',16],['edit media',16],['send text',undefined],['delete',16],['edit text',17],
  ]);
  tg.editMessageText = async () => { throw new Error('Telegram timeout'); };
  await panel.text(ctx,'Coba lagi',{});
  assert.equal(calls.length,6);
});

sqliteTest('live local HTTP: inventory fail closed; encrypted credential and account boundaries; DNS writes audited', async t => {
  const { accounts, commerce, add, store, filename, state } = await fixture(t);
  const civo = await add(0, 'civo');
  commerce.setRule(5, civo, 'TEST1', 'g3.small', rule);
  assert.equal((await commerce.catalog('SUBSLOW', 30)).items.length, 1);
  assert.equal(accounts.get(6, civo), undefined);
  assert(!fs.readFileSync(filename).includes('fixture-only-token'));
  const secondConnection = openStorage(filename);
  assert.equal(secondConnection.get('SELECT name FROM cloud_accounts WHERE id=?', civo).name, 'Test');
  secondConnection.close();
  state.quotaBroken = true;
  assert.equal((await accounts.inventory(civo, 'TEST1', true))[0].state, 'PROVIDER ERROR');
  const cloudflare = await add(6, 'cloudflare');
  const dns = createDNS(accounts);
  await assert.rejects(dns.zones(7, cloudflare), /tidak tersedia/);
  await assert.rejects(dns.write(6, 6, cloudflare, 'z2', 'POST', null, {}), /tidak terotorisasi/);
  assert.equal((await dns.zones(6, cloudflare))[0].name, 'example.test');
  await dns.write(6, 6, cloudflare, 'z1', 'POST', null, { name: 'www', type: 'A', content: '192.0.2.10', ttl: 300 });
  assert.equal(state.records[0].name, 'www.example.test');
  assert.equal(store.get("SELECT actor FROM audit_logs WHERE action='dns.POST'").actor, 6);
});

sqliteTest('duplicate invoice/status, payment binding, durable uncertain lock and Civo reconciliation', async t => {
  const { accounts, commerce, add, store, state, advance, key, now, gateway } = await fixture(t);
  const account = await add(0, 'civo');
  commerce.setRule(5, account, 'TEST1', 'g3.small', rule);
  const [selection] = (await commerce.catalog('MEDIUM', 30)).items;
  const id = randomUUID();
  await Promise.all([commerce.invoice(7, id, selection, 'host'), commerce.invoice(7, id, selection, 'host')]);
  assert.equal(state.invoices, 1);
  assert(Buffer.isBuffer((await commerce.qrPhoto(7, id)).source));
  assert.equal((await commerce.provision(7, id)).state, 'pending');
  assert.equal(state.creates.length, 0);
  state.status = 'paid';
  const results = await Promise.all([commerce.sync(id, 7), commerce.sync(id, 7)]);
  assert.equal(results.filter(r => r.changed).length, 1);
  state.uncertain = true;
  await Promise.all([commerce.provision(7, id), commerce.provision(7, id)]);
  assert.equal(commerce.order(id).state, 'uncertain');
  const reopened = createCommerce({ store, vault: vault(key), now, accounts, gateway, salesEnabled: true });
  assert.equal((await reopened.provision(7, id)).state, 'uncertain');
  assert.equal(state.creates.length, 1);
  const alias = await add(0, 'civo', 'Same provider account');
  commerce.setRule(5, alias, 'TEST1', 'g3.small', rule);
  const aliasSelection = (await commerce.catalog('MEDIUM', 30, true)).items.find(item => item.accountId === alias);
  const aliasOrder = randomUUID();
  await commerce.invoice(7, aliasOrder, aliasSelection, 'another');
  await commerce.sync(aliasOrder, 7);
  assert.equal((await reopened.provision(7, aliasOrder)).state, 'paid');
  assert.equal(state.creates.length, 1);
  advance(121_000);
  assert.equal(await reopened.reconcile(5, id), true);
  assert.equal(commerce.order(id).state, 'active');
  assert.equal(commerce.warranty(id).remaining, 2);
  assert.equal(state.creates[0].source_type, 'diskimage');
  assert.throws(() => commerce.myOrder(8, id));

  const other = randomUUID();
  await commerce.invoice(7, other, selection, 'other');
  state.verified = false;
  assert.equal((await commerce.sync(other, 7)).order.state, 'payment_review');
  assert.equal((await commerce.provision(7, other)).state, 'payment_review');
  assert.equal(state.creates.length, 1);
});

sqliteTest('paid stock alternatives require ownership and explicit choice with an unchanged price', async t => {
  const { accounts, commerce, add, state } = await fixture(t);
  const first = await add(0, 'civo', 'First');
  const second = await add(0, 'civo', 'Second');
  commerce.setRule(5, first, 'TEST1', 'g3.small', rule);
  commerce.setRule(5, second, 'TEST1', 'g3.small', rule);
  const [initial] = (await commerce.catalog('SUBSLOW', 30)).items;
  const id = randomUUID();
  await commerce.invoice(7, id, initial, 'primary');
  state.status = 'paid';
  await commerce.sync(id, 7);
  accounts.change(0, initial.accountId, 'toggle', 5);
  assert.equal((await commerce.provision(7, id)).state, 'stock_review');
  assert.equal(state.creates.length, 0);
  const [alternative] = await commerce.alternatives(7, id);
  assert.notEqual(alternative.accountId, initial.accountId);
  await assert.rejects(commerce.chooseAlternative(8, id, alternative));
  assert.equal((await commerce.chooseAlternative(7, id, alternative)).state, 'paid');
  assert.equal(state.creates.length, 0);
  await commerce.provision(7, id);
  assert.equal(commerce.order(id).account_id, alternative.accountId);
  assert.equal(state.creates.length, 1);
});

sqliteTest('recheck after payment protects funds; refund is unique; approved replacement preserves the old VPS', async t => {
  const { commerce, add, state, store } = await fixture(t);
  const account = await add(0, 'civo');
  commerce.setRule(5, account, 'TEST1', 'g3.small', rule);
  const [selection] = (await commerce.catalog('SUBSLOW', 30)).items;
  const id = randomUUID();
  await commerce.invoice(7, id, selection, 'stock');
  state.status = 'paid';
  await commerce.sync(id, 7);
  state.quotaBroken = true;
  assert.equal((await commerce.provision(7, id)).state, 'stock_review');
  assert.equal(commerce.recordRefund(5, id, 'fixture-refund-1').state, 'refunded');
  assert.throws(() => commerce.recordRefund(5, id, 'fixture-refund-2'));
  assert.equal(state.creates.length, 0);

  state.quotaBroken = false;
  const vps = randomUUID();
  await commerce.invoice(7, vps, selection, 'warranty');
  await commerce.sync(vps, 7);
  assert.equal((await commerce.provision(7, vps)).state, 'active');
  assert.equal(commerce.delivery(7, vps), 'fixture-password');
  commerce.clearDelivery(7, vps);
  assert.equal(commerce.delivery(7, vps), null);
  const claim = commerce.claim(7, vps, 'test reason for replacement');
  assert.throws(() => commerce.claim(7, vps, 'a second open claim'));
  await assert.rejects(commerce.replace(5, claim), /belum disetujui/);
  state.instances[0].status = 'STOPPED';
  await commerce.review(5, claim, true);
  assert.equal((await commerce.replace(5, claim)).state, 'completed');
  assert.equal(commerce.warranty(vps).remaining, 0);
  assert.equal(state.instances.length, 2);
  assert.equal(store.get('SELECT previous_id FROM replacements WHERE claim_id=?', claim).previous_id, 'instance-1');
});

test('pricing floor, tier differences, explicitly enabled promo and DNS validation', async () => {
  assert(quote(rule, 'ULTRA', 60) > quote(rule, 'MEDIUM', 30));
  assert(quote(rule, 'SUBSLOW', 30) >= rule.monthlyUsd * rule.fx + rule.operations);
  assert.equal(quote({ ...rule, promo: 1000 }, 'SUBSLOW', 30), 5000);
  assert.throws(() => recordInput('cloudflare', 'example.test', { name: '@', type: 'AAAA', content: '192.0.2.1', ttl: 60 }));
  assert.throws(() => recordInput('civo', 'example.test', { name: '@', type: 'AAAA', content: '2001:db8::1', ttl: 60 }));
  assert.match(await propagation('example.test', 'MX', 'mail.test', false, { resolve: async () => [{ exchange: 'mail.test', priority: 5 }] }, 10), /belum terlihat/);
});

sqliteTest('entry promo is an explicit 30-day offer for detected 1 GB / 1 core only, preserving higher tiers and cost protection', async t => {
  const { commerce, state, add } = await fixture(t);
  const accountId = await add(0,'civo');
  state.sizes = [
    { name:'g3.xsmall', selectable:true, cpu_cores:1, ram_mb:1024, disk_gb:25 },
    { name:'g3.small', selectable:true, cpu_cores:2, ram_mb:2048, disk_gb:50 },
  ];
  const choice = { accountId, region:'TEST1', size:'g3.xsmall', cpu:1, ram:1024, network:'net-a', firewall:'fw-a' };
  assert.equal((await commerce.catalog('SUBSLOW',30)).items.length,0, 'discovery alone does not publish a promo');
  const promo = await commerce.priceDraft(5,choice,85000,undefined,'entry');
  assert.deepEqual(promo.amounts,{ SUBSLOW:5000, MEDIUM:6250, ULTRA:8000 });
  await assert.rejects(commerce.priceDraft(5,{ ...choice, cpu:2 },85000,undefined,'entry'),/1 GB RAM/);
  await assert.rejects(commerce.savePriceDraft(7,promo),/Akses khusus/);
  await commerce.savePriceDraft(5,promo);
  const value = await commerce.priceDraft(5,{ ...choice, size:'g3.small', cpu:2, ram:2048 },100000,undefined,'value');
  assert.deepEqual(value.amounts,{ SUBSLOW:105000, MEDIUM:131250, ULTRA:168000 });
  await commerce.savePriceDraft(5,value);
  const [entry, larger] = (await commerce.catalog('SUBSLOW',30)).items;
  assert.equal(entry.entryPromo,true);
  assert.equal(entry.amount,5000);
  assert.equal(larger.amount,105000);
  assert.equal(larger.entryPromo,false);
  assert.equal((await commerce.catalog('MEDIUM',30)).items[0].amount,6250);
  assert.equal((await commerce.catalog('ULTRA',30)).items[0].amount,8000);
  assert((await commerce.catalog('SUBSLOW',60)).items[0].amount >= 170000);
  const sale = await commerce.invoice(7,randomUUID(),entry,'fixture-promo');
  assert.equal(sale.order.state,'pending');
  assert.equal(sale.order.amount,5000);
});

sqliteTest('automatic warranty needs two Civo failure readings and refuses replacements for active, stopped, unknown or recovered VPS', async t => {
  const { commerce, state, store, advance, add } = await fixture(t);
  const account = await add(0,'civo');
  commerce.setRule(5,account,'TEST1','g3.small',rule);
  async function prepared(tier, hostname) {
    const [sku] = (await commerce.catalog(tier,30)).items;
    const id = randomUUID();
    await commerce.invoice(7,id,sku,hostname);
    state.status = 'paid';
    await commerce.sync(id,7);
    assert.equal((await commerce.provision(7,id)).state,'active');
    return { id, vm:state.instances.at(-1) };
  }
  const original = await prepared('SUBSLOW','warranty-auto');
  original.vm.status='ACTIVE';
  const claim = commerce.claim(7,original.id,'Server inaccessible, please check the provider', { automatic:true });
  await assert.rejects(commerce.checkWarranty(8,claim),/Akses khusus/);
  await assert.rejects(commerce.review(7,claim,true),/Akses khusus/);
  assert.equal((await commerce.checkWarranty(7,claim)).verdict,'running');
  assert.equal((await commerce.warranty(original.id)).remaining,1);
  await assert.rejects(commerce.review(5,claim,true),/belum mengonfirmasi/);
  original.vm.status='STOPPED';
  advance(31_000);
  assert.equal((await commerce.checkWarranty(7,claim)).verdict,'stopped');
  advance(121_000);
  await commerce.pollWarranty();
  assert.equal(state.creates.length,1);
  state.detailsUnavailable=true;
  assert.equal((await commerce.checkWarranty(7,claim)).verdict,'unknown');
  assert.equal(state.creates.length,1);

  state.detailsUnavailable=false;
  original.vm.status='ERROR';
  advance(31_000);
  assert.equal((await commerce.checkWarranty(7,claim)).verdict,'fault');
  advance(119_999);
  await commerce.pollWarranty();
  assert.equal(state.creates.length,1);
  state.detailStatuses=['ERROR','ACTIVE'];
  advance(1);
  await commerce.pollWarranty();
  assert.equal(state.creates.length,1, 'it recovered during the final preflight');
  assert.equal(commerce.warranty(original.id).claims[0].state,'pending');
  assert.equal(commerce.warranty(original.id).claims[0].verdict,'running');

  advance(31_000);
  await commerce.checkWarranty(7,claim);
  advance(120_000);
  await Promise.all([commerce.pollWarranty(),commerce.pollWarranty()]);
  assert.equal(state.creates.length,2,'one replacement despite concurrent workers');
  assert.equal(commerce.warranty(original.id).claims[0].state,'completed');
  assert.equal(commerce.warranty(original.id).remaining,0);
  assert(state.instances.includes(original.vm), 'the original VPS remains on the provider');
  assert.equal(store.get('SELECT previous_id FROM replacements WHERE claim_id=?',claim).previous_id,original.vm.id);
  assert.throws(() => commerce.claim(7,original.id,'No remaining entitlement'),/tidak memenuhi syarat/);

  const medium = await prepared('MEDIUM','warranty-medium');
  const ultra = await prepared('ULTRA','warranty-ultra');
  assert.equal(commerce.warranty(medium.id).remaining,2);
  assert.equal(commerce.warranty(ultra.id).remaining,3);
  medium.vm.status = 'ERROR';
  const uncertain = commerce.claim(7,medium.id,'Provider reports a prolonged failure',{ automatic:true });
  await commerce.checkWarranty(7,uncertain);
  advance(120_000);
  state.uncertain=true;
  await commerce.pollWarranty();
  const afterCreate = state.creates.length;
  assert.equal(commerce.warranty(medium.id).claims[0].state,'uncertain');
  assert.equal(commerce.warranty(medium.id).remaining,2);
  advance(120_000);
  await commerce.pollWarranty();
  assert.equal(state.creates.length,afterCreate,'do not retry a create with an unknown outcome');
  assert.equal(await commerce.reconcileReplacement(5,uncertain),true);
  assert.equal(commerce.warranty(medium.id).remaining,1);
  advance(8 * 86_400_000);
  assert.throws(() => commerce.claim(7,medium.id,'Warranty window has passed'),/tidak memenuhi syarat/);
  assert(commerce.claim(7,ultra.id,'Still eligible within thirty days'));
});

test('receipt PNG uses explicit payment amount and has Telegram-compatible dimensions', () => {
  assert.equal(receiptData({ id: 'ORD123', amount: 5000, total: 4000, paidAt: Date.now() }), null);
  const data = receiptData({ id: 'ORD123', product: 'VPS & <Cloud>', amount: 5000, total: 5030, paidAt: Date.now(), method: 'QRIS' });
  assert.equal(data.fee, 30);
  const picture = renderReceipt(data);
  assert.equal(picture.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([picture.readUInt32BE(16), picture.readUInt32BE(20)], [840, 1010]);
});

test('legacy receipts send only to the paid owner; a failed upload can be retried without touching orders JSON', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const row = { id: 'ORD835', status: 'pending', type: 'node_panel', method: 'balance', telegramId: 5, amount: 10000,
    total: 10000, paidAt: new Date().toISOString(), meta: { secret: 'never-render-this' } };
  const database = { getOrder: async () => row };
  let sends = 0;
  const telegram = { async sendPhoto(id, photo, opts) {
    sends++;
    assert.equal(id, row.telegramId);
    assert(Buffer.isBuffer(photo.source));
    assert(opts.protect_content);
    assert(!opts.caption.includes(row.meta.secret));
    if (sends === 1) throw new Error('temporary');
  } };
  await sendLegacyReceipt(database, telegram, row.id, dir);
  assert.equal(sends, 0);
  row.status = 'paid';
  await sendLegacyReceipt(database, telegram, row.id, dir);
  await Promise.all([sendLegacyReceipt(database, telegram, row.id, dir), sendLegacyReceipt(database, telegram, row.id, dir)]);
  await sendLegacyReceipt(database, telegram, row.id, dir);
  assert.equal(sends, 2);
});

sqliteTest('verified payments queue one receipt; concurrent workers and temporary Telegram errors are handled', async t => {
  const { store, commerce, add, state, advance, now } = await fixture(t);
  const account = await add(0, 'civo');
  commerce.setRule(5, account, 'TEST1', 'g3.small', rule);
  const [selection] = (await commerce.catalog('MEDIUM', 30)).items;
  const id = randomUUID();
  const x = createExperience({ store, commerce, now });
  await commerce.invoice(7, id, selection, 'receipt');
  const sent = [];
  let shouldFail = true;
  const telegram = { async sendPhoto(customer, file, opts) {
    if (shouldFail) throw { response: { parameters: { retry_after: 5 } } };
    sent.push({ customer, file, opts });
  } };
  assert.equal(await x.dispatch(telegram, id), false);
  await assert.rejects(x.resend(telegram, 7, id), /belum terverifikasi/);
  state.status = 'paid';
  await Promise.all([commerce.sync(id, 7), commerce.sync(id, 7)]);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM order_notices WHERE order_id=?', id).n, 1);
  await assert.rejects(x.resend(telegram, 8, id), /tidak ditemukan/);
  assert.equal(await x.dispatch(telegram, id), false);
  shouldFail = false;
  assert.equal(await x.dispatch(telegram, id), false);
  advance(5500);
  await Promise.all([x.drain(telegram), x.dispatch(telegram, id)]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customer, 7);
  assert.match(sent[0].opts.caption, /Total dibayar:/);
  assert(sent[0].file.source.length > 1000);
  assert.equal(await x.dispatch(telegram, id), false);
  await x.resend(telegram, 7, id);
  assert.equal(sent.length, 2);
});

sqliteTest('favorites, order filters and expiry are customer scoped; report counts only verified money', async t => {
  const { store, commerce, add, state, advance, now } = await fixture(t);
  const account = await add(0, 'civo');
  commerce.setRule(5, account, 'TEST1', 'g3.small', rule);
  const [selection] = (await commerce.catalog('SUBSLOW', 30)).items;
  const x = createExperience({ store, commerce, now });
  const fav = x.saveFavorite(7, selection);
  assert.equal(x.saveFavorite(7, { ...selection, amount: 5000 }), fav);
  assert.deepEqual(x.favorites(8), []);
  x.removeFavorite(8, fav);
  assert.equal(x.favorites(7)[0].id, fav);
  assert.equal(x.favorites(7)[0].amount, undefined);
  assert.deepEqual(matchOffers([{ ...selection, os: 'Ubuntu' }, { ...selection, os: 'Debian', ram: 8192 }], 'ubuntu 4gb', 'ram').map(v => v.os), ['Ubuntu']);
  const id = randomUUID();
  await commerce.invoice(7, id, selection, 'expiry');
  assert.equal(x.orders(7, 'awaiting').length, 1);
  assert.equal(x.summary(7).collected, 0);
  state.status = 'paid';
  await commerce.sync(id, 7);
  assert.equal(x.orders(8, 'paid').length, 0);
  assert.equal(x.orders(7, 'paid').length, 1);
  assert.equal(x.summary(7).collected, selection.amount + 13);
  assert.match(x.exportSales(7).toString(), new RegExp(id));
  assert.equal(csvCell('=1+2'), '"\'=1+2"');
  await commerce.provision(7, id);
  const messages = [];
  const telegram = { sendMessage: async (customer, body) => { messages.push({ customer, body }); }, sendPhoto: async () => {} };
  await x.drain(telegram);
  assert.equal(messages.length, 0);
  advance(28 * 86_400_000);
  assert.equal(x.expiring(7)[0].id, id);
  assert.equal(x.expiring(8).length, 0);
  await x.drain(telegram);
  await x.drain(telegram);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].customer, 7);
});

sqliteTest('CSV authorization is rechecked in the Telegram callback', async t => {
  const { store, commerce, now } = await fixture(t);
  let staff = false;
  const exports = [];
  const ui = createUI({ getSystem: () => ({ experience: createExperience({ store, commerce, now }) }),
    db: { isAdmin: async () => staff } });
  const ctx = {
    from: { id: 7 }, chat: { type: 'private' }, callbackQuery: { data: 'ec:csv:7' },
    answerCbQuery: async () => {}, reply: async () => {},
    replyWithDocument: async (file, opts) => exports.push({ file, opts }),
  };
  await ui.callback(ctx);
  assert.equal(exports.length, 0);
  staff = true;
  await ui.callback(ctx);
  assert.equal(exports.length, 1);
  assert(exports[0].opts.protect_content);
  assert.match(exports[0].file.source.toString(), /^\ufeffid,status/);
});

sqliteTest('new tables migrate a prior V2 database without changing existing orders', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-migration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'old.sqlite');
  const store = openStorage(file);
  store.run('INSERT INTO cloud_accounts VALUES (?,?,?,?,?,?,?,?)', 'a', 'civo', 0, 'A', 1, 'healthy', 1, '{}');
  store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)', 'o', 7, 'a', '{}', 5000, 'paid', 1, 2, 2);
  store.run('INSERT INTO payments(order_id,reference,payable) VALUES (?,?,?)', 'o', 'old-payment', 5013);
  store.close();
  const old = new DatabaseSync(file);
  old.exec('DROP TABLE warranty_checks; DROP TABLE cloud_access_sends; DROP TABLE cloud_settings; DROP TABLE rdp_setups; DROP TABLE support_messages; DROP TABLE support_tickets; DROP TABLE cloud_announcements; DROP TABLE service_aliases; DROP TABLE cloud_preferences; DROP TABLE instance_watch; DROP TABLE care_outbox; DROP TABLE order_notices; DROP TABLE catalog_favorites; PRAGMA user_version=3;');
  old.close();
  const migrated = openStorage(file);
  assert.equal(migrated.get('SELECT state FROM orders WHERE id=?', 'o').state, 'paid');
  assert.equal(migrated.get('SELECT payable FROM payments WHERE order_id=?', 'o').payable, 5013);
  assert.equal(migrated.all('SELECT * FROM order_notices').length, 0);
  migrated.close();
});

test('RDP bootstrap uses fresh password hash and public key, masks listeners until secure, and needs no KVM', () => {
  const pair = utils.generateKeyPairSync('ed25519');
  const normalized = buyerKey(pair.public.trim() + ' local-comment');
  assert.throws(() => buyerKey(pair.private), /public key/);
  assert.throws(() => buyerKey(pair.public.trim() + '\nunsafe-comment'), /public key/);
  assert.throws(() => buyerKey('ssh-ed25519 AAA'), /tidak valid/);
  const material = makeBootstrap(normalized);
  assert.equal(spawnSync('bash', ['-n'], { input: material.script }).status, 0);
  assert(material.script.includes(Buffer.from(normalized).toString('base64')));
  assert(!material.script.includes(material.password));
  assert(!material.script.includes(material.healthKey));
  assert(!material.script.includes('@@'));
  const mask = 'systemctl mask xrdp.service xrdp-sesman.service';
  assert(material.script.indexOf(mask) < material.script.indexOf('apt-get'));
  assert.match(material.script, /tcp:\/\/127\.0\.0\.1:3389/);
  assert.match(material.script, /PermitRootLogin no/);
  assert.match(material.script, /KbdInteractiveAuthentication no/);
  assert.doesNotMatch(material.script, /dev\/kvm|qemu|dockur/);
  for (const addr of ['127.0.0.1','169.254.169.254','192.168.1.5','100.65.0.1','192.0.2.15','::1']) assert(!publicIPv4(addr));
  assert(publicIPv4('93.184.216.34'));
});

test('RDP health verifies SSH host key before requesting the fixed command', async t => {
  const host = utils.generateKeyPairSync('ed25519');
  const pin = createHash('sha256').update(utils.parseKey(host.public).getPublicSSH()).digest('base64');
  const health = utils.generateKeyPairSync('ed25519');
  const cert = 'e'.repeat(64);
  let checked = 0;
  let authenticated = 0;
  const connections = new Set();
  const server = new SSHServer({ hostKeys: [host.private] }, conn => {
    connections.add(conn);
    conn.on('error', () => {}).on('close', () => connections.delete(conn))
      .on('authentication', ctx => {
        if (ctx.username !== 'apx-health' || ctx.method !== 'publickey') return ctx.reject(['publickey']);
        authenticated++;
        ctx.accept();
      }).on('ready', () => conn.on('session', accept => accept().on('exec', (start, _, info) => {
        assert.equal(info.command, '/usr/local/sbin/apx-rdp-health');
        checked++;
        const channel = start();
        channel.write('APXID-RDP-READY ' + cert + '\n');
        channel.exit(0);
        channel.end();
      })));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const conn of connections) conn.end(); return new Promise(resolve => server.close(resolve)); });
  const localClient = () => {
    const client = new SSHClient();
    const connect = client.connect.bind(client);
    client.connect = params => connect({ ...params, host:'127.0.0.1', port: server.address().port });
    return client;
  };
  const request = { ip: '93.184.216.34', healthKey: health.private };
  assert.equal(await probeRdp({ ...request, pin: 'wrong-key' }, localClient), null);
  assert.equal(authenticated, 0);
  assert.equal(await probeRdp({ ...request, pin }, localClient), cert);
  assert.equal(checked, 1);
});

sqliteTest('RDP uses VPS inventory and QRIS, stages one Civo request, never announces early, and keeps credentials private', async t => {
  const { accounts, add, store, now, advance, key, state, gateway: paymentGateway } = await fixture(t);
  const account = await add(0, 'civo');
  state.images = [
    { id:'noble', state:'available', name:'Ubuntu 24.04', distribution:'ubuntu', architecture:'amd64' },
    { id:'jammy', state:'available', name:'Ubuntu 22.04', distribution:'ubuntu', architecture:'amd64' },
    { id:'arm', state:'available', name:'Ubuntu 24.04 arm', distribution:'ubuntu', architecture:'arm64' },
  ];
  const v = vault(key);
  const probes = [];
  let certificate = null;
  const rdp = createRdp({ store, vault: v, now, probe: async info => { probes.push(info); return certificate; } });
  const commerce = createCommerce({ store, accounts, gateway: paymentGateway, vault: v, now, salesEnabled:true, rdpSalesEnabled:true, rdp });
  const blocked = createCommerce({ store, accounts, gateway: paymentGateway, vault: v, now, salesEnabled:true, rdp });
  assert.equal((await blocked.catalog('MEDIUM',30,false,'rdp')).disabled,true);
  commerce.setRule(5, account, 'TEST1', 'g3.small', { ...rule, rdpImage:'arm', rdpSurcharge:1000 });
  assert.equal((await commerce.catalog('MEDIUM',30,false,'rdp')).items.length,0);
  commerce.setRule(5, account, 'TEST1', 'g3.small', { ...rule, rdpImage:'noble', rdpSurcharge:1000 });
  const [desktop] = (await commerce.catalog('MEDIUM',30,false,'rdp')).items;
  assert.equal((await commerce.catalog('MEDIUM',30)).items.length,3);
  assert.equal(desktop.image,'noble');
  assert.equal(desktop.amount,quote(rule,'MEDIUM',30)+1000);
  const pair = utils.generateKeyPairSync('ed25519');
  const id = randomUUID();
  await assert.rejects(commerce.invoice(7,id,desktop,'desktop',pair.private),/public key/);
  assert.equal(state.invoices,undefined);
  await commerce.invoice(7,id,desktop,'desktop',pair.public);
  await commerce.provision(7,id);
  assert.equal(state.creates.length,0);
  state.status = 'paid';
  await commerce.sync(id,7);
  assert.match(JSON.parse(store.get('SELECT payload FROM order_notices WHERE order_id=?',id).payload).product,/RDP LINUX/);
  state.uncertain = true;
  await Promise.all([commerce.provision(7,id), commerce.provision(7,id)]);
  assert.equal(commerce.order(id).state,'uncertain');
  assert.equal(state.creates.length,1);
  assert.equal(state.creates[0].public_ip,'create');
  assert.equal(state.creates[0].ssh_key_id,undefined);
  assert.match(state.creates[0].script,/apx-rdp-health/);
  advance(121_000);
  assert.equal(await commerce.reconcile(5,id),true);
  assert.equal(commerce.delivery(7,id),null);
  assert.equal(rdp.access(8,id),undefined);
  assert.equal(rdp.access(7,id).password,null);
  const lookup = (actor,order) => commerce.instanceAction(actor,order,'details');
  const sent = [];
  const telegram = { sendMessage: async (...args) => sent.push(args) };
  await rdp.poll(lookup,telegram);
  assert.equal(probes.length,0);
  state.instances[0].status = 'ACTIVE';
  state.instances[0].public_ip = '93.184.216.34';
  advance(46_000);
  await rdp.poll(lookup,telegram);
  assert.equal(probes.length,1);
  assert.equal(sent.length,0);
  advance(100 * 60_000);
  await rdp.poll(lookup,telegram);
  assert.equal(rdp.status(7,id).state,'review');
  assert.equal(rdp.retry(id),true);
  certificate='a'.repeat(64);
  await Promise.all([rdp.poll(lookup,telegram),rdp.poll(lookup,telegram)]);
  assert.equal(sent.length,1);
  assert.equal(sent[0][0],7);
  const access = rdp.access(7,id);
  assert.equal(access.state,'ready');
  assert(!sent[0][1].includes(access.password));
  assert(!state.creates[0].script.includes(access.password));
  rdp.markDelivered(7,id,access.tag);
  assert.equal(rdp.access(7,id).password,null);
  await rdp.poll(lookup,telegram);
  assert.equal(sent.length,1);
  assert.equal(state.creates.length,1);
});

sqliteTest('support protects linked orders and threads, enforces assignment, and records close and rating', async t => {
  const { accounts, commerce, add, store, now, advance, key } = await fixture(t);
  const care = createCare({ store, vault: vault(key), commerce, accounts, now, isAdmin: async actor => actor === 10 });
  const account = await add(0, 'civo');
  commerce.setRule(5, account, 'TEST1', 'g3.small', rule);
  const [selection] = (await commerce.catalog('SUBSLOW', 30)).items;
  const id = randomUUID();
  await commerce.invoice(7, id, selection, 'helpdesk');
  assert.throws(() => care.createTicket(8, 'order', 'Order does not belong to me', id), /tidak ditemukan/);
  const tkt = care.createTicket(7, 'order', 'Customer reports an invoice issue', id);
  assert.equal(tkt.order_id, id);
  assert.equal(care.tickets(10, true, 'unassigned')[0].id, tkt.id);
  assert.equal(care.tickets(8, false).length, 0);
  assert.throws(() => care.messages(tkt.id, 8, false), /tidak ditemukan/);
  assert(!store.get('SELECT envelope FROM support_messages WHERE ticket_id=?', tkt.id).envelope.includes('invoice issue'));
  assert.throws(() => care.reply(tkt.id, 10, true, 'I want to reply first'), /ditugaskan/);
  assert.throws(() => care.assign(tkt.id, 7, false), /admin/);
  care.assign(tkt.id, 10, true);
  assert.throws(() => care.assign(tkt.id, 11, true), /berubah penugasan/);
  assert.throws(() => care.reply(tkt.id, 11, true, 'Reply as other agent'), /ditugaskan/);
  care.reply(tkt.id, 10, true, 'Thanks; your inquiry is under review.');
  const sent = [];
  const telegram = { sendMessage: async (...args) => { sent.push(args); } };
  await Promise.all([care.poll(telegram), care.poll(telegram)]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 7);
  assert(!sent[0][1].includes('under review'));
  assert.equal(care.messages(tkt.id, 7, false).at(-1).text, 'Thanks; your inquiry is under review.');
  care.state(tkt.id, 7, false, false);
  assert.throws(() => care.reply(tkt.id, 10, true, 'Too late'), /ditutup/);
  assert.throws(() => care.rate(tkt.id, 8, 5));
  care.rate(tkt.id, 7, 4);
  assert.deepEqual({ ...care.feedback() }, { rated: 1, average: 4 });
  assert.throws(() => care.rate(tkt.id, 7, 5), /sudah dinilai/);
  care.state(tkt.id, 7, false, true);
  assert.equal(care.getTicket(tkt.id, 7, false).assigned_to, null);
  care.state(tkt.id, 7, false, false);
  advance(8 * 86_400_000);
  assert.throws(() => care.state(tkt.id, 7, false, true), /tujuh hari/);
});

sqliteTest('announcements follow their publish window and staff permission is rechecked on confirmation', async t => {
  const { accounts, commerce, store, now, advance, key } = await fixture(t);
  const care = createCare({ store, vault: vault(key), commerce, accounts, now, isAdmin: async () => true });
  let admin = true;
  const ui = createUI({ getSystem: () => ({ care }), db: { isAdmin: async () => admin }, now });
  const screens = [];
  const ctx = { from: { id: 10 }, chat: { type: 'private' }, answerCbQuery: async () => {},
    reply: async (body, opts) => { screens.push({ body, opts }); } };
  await ui.callback({ ...ctx, callbackQuery: { data: 'ec:anncompose' } });
  await ui.text({ ...ctx, message: { text: 'Jadwal dukungan | Dukungan tutup pukul 20.00 | 2 | 1' } });
  const submit = screens.at(-1).opts.reply_markup.inline_keyboard.flat().find(button => button.text === '✅ Konfirmasi').callback_data;
  admin = false;
  await ui.callback({ ...ctx, callbackQuery: { data: submit } });
  assert.deepEqual(care.announcements(true), []);
  admin = true;
  await ui.callback({ ...ctx, callbackQuery: { data: submit } });
  assert.equal(care.announcements(true).length, 1);
  assert.deepEqual(care.announcements(), []);
  advance(2 * 3_600_000);
  assert.equal(care.announcements()[0].title, 'Jadwal dukungan');
  care.withdraw(10, care.announcements()[0].id);
  assert.deepEqual(care.announcements(), []);
  care.addAnnouncement(10, 'Waktu terbatas', 'Terbit satu jam', 0, 1);
  assert.equal(care.announcements().length, 1);
  advance(3_600_000);
  assert.deepEqual(care.announcements(), []);
});

sqliteTest('VPS readiness requires the live linked instance and public IP, honors preferences, and notifies once', async t => {
  const { accounts, commerce, add, state, store, now, advance, key } = await fixture(t);
  const care = createCare({ store, vault: vault(key), commerce, accounts, now, isAdmin: async () => true });
  const experience = createExperience({ store, commerce, now });
  const account = await add(0, 'civo');
  commerce.setRule(5, account, 'TEST1', 'g3.small', rule);
  const [selection] = (await commerce.catalog('SUBSLOW', 30)).items;
  const id = randomUUID();
  await commerce.invoice(7, id, selection, 'ready');
  state.status = 'paid';
  await commerce.sync(id, 7);
  await commerce.provision(7, id);
  const messages = [];
  const photos = [];
  const telegram = { sendMessage: async (...args) => { messages.push(args); }, sendPhoto: async (...args) => { photos.push(args); } };
  advance(30_000);
  await care.poll(telegram);
  assert.equal(messages.length, 0);
  state.instances[0].status = 'ACTIVE';
  state.instances[0].public_ip = null;
  advance(121_000);
  await care.poll(telegram);
  assert.equal(messages.length, 0);
  state.instances[0].public_ip = '192.0.2.44';
  care.togglePreference(7, 'ready');
  advance(121_000);
  await care.poll(telegram);
  assert.equal(messages.length, 0);
  care.togglePreference(7, 'ready');
  await Promise.all([care.poll(telegram), care.poll(telegram)]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0], 7);
  assert.match(messages[0][1], /VPS aktif/);
  assert.match(messages[0][1], /192\.0\.2\.44[\s\S]*Pengguna SSH: civo[\s\S]*Password awal: fixture-password/);
  assert.equal(messages[0][2].protect_content,true);
  assert.equal(commerce.delivery(7,id),null);
  await care.poll(telegram);
  assert.equal(messages.length, 1);
  assert.throws(() => care.setAlias(8, id, 'Forbidden'), /tidak ditemukan/);
  care.setAlias(7, id, 'Server Jakarta');
  assert.equal(care.aliases(7)[id], 'Server Jakarta');
  assert.deepEqual(care.aliases(8), {});
  await assert.rejects(care.downloadService(8, id), /tidak ditemukan/);
  const data = (await care.downloadService(7, id)).toString();
  assert.match(data, /Server Jakarta/);
  assert.match(data, /192\.0\.2\.44/);
  assert(!data.includes('fixture-password'));
  care.setAlias(7, id, '-');
  assert.deepEqual(care.aliases(7), {});
  care.togglePreference(7, 'expiry');
  advance(28 * 86_400_000);
  await experience.drain(telegram);
  assert.equal(photos.length, 1);
  assert.equal(messages.length, 1);
  care.togglePreference(7, 'expiry');
  await experience.drain(telegram);
  assert.equal(messages.length, 2);
});

sqliteTest('unacknowledged Telegram access send does not repeat without an explicit buyer retry', async t => {
  const { commerce, add, state } = await fixture(t);
  const account = await add(0, 'civo');
  commerce.setRule(5,account,'TEST1','g3.small',rule);
  const [offer] = (await commerce.catalog('SUBSLOW',30)).items;
  const id = randomUUID();
  await commerce.invoice(7,id,offer,'delivery-demo');
  state.status = 'paid';
  await commerce.sync(id,7);
  await commerce.provision(7,id);
  let sends = 0;
  const telegram = { sendMessage: async (customer, text, opts) => {
    assert.equal(customer,7);
    assert(opts.protect_content);
    assert.match(text,/Password awal: fixture-password/);
    if (++sends === 1) throw new Error('Telegram broke the connection');
  } };
  await assert.rejects(commerce.sendAccess(telegram,8,id),/tidak ditemukan/);
  assert.equal(await commerce.sendAccess(telegram,7,id),'waiting');
  assert.equal(sends,0);
  state.instances[0].status = 'ACTIVE';
  const attempts = await Promise.all([commerce.sendAccess(telegram,7,id),commerce.sendAccess(telegram,7,id)]);
  assert(attempts.includes('uncertain'));
  assert.equal(sends,1);
  assert.equal(await commerce.sendAccess(telegram,7,id),'uncertain');
  assert.equal(await commerce.sendAccess(telegram,7,id,{retry:true}),'sent');
  assert.equal(await commerce.sendAccess(telegram,7,id,{retry:true}),'already');
  assert.equal(sends,2);
  assert.equal(commerce.delivery(7,id),null);
});

sqliteTest('Telegram API wizard deletes token before validation and rechecks admin on confirmation', async t => {
  const { accounts } = await fixture(t);
  let staff = true;
  const ui = createUI({ getSystem: () => ({ accounts }), db: { isAdmin: async () => staff } });
  const screens = [];
  const stub = {
    from: { id: 5 }, chat: { type: 'private' }, state: {},
    reply: async (body, opts) => { screens.push({ body, opts }); },
    answerCbQuery: async () => {}, deleteMessage: async () => { screens.push({ erased: true }); },
  };
  const click = action => ui.callback({ ...stub, callbackQuery: { data: action } });
  const lastButton = label => screens.at(-1).opts.reply_markup.inline_keyboard.flat().find(b => b.text === label).callback_data;
  await click('ec:add:s');
  await click(lastButton('Civo Cloud'));
  await ui.text({ ...stub, message: { text: 'Production Civo' } });
  const secret = { ...stub, message: { text: 'fixture-only-token' } };
  await ui.scrubToken(secret, () => ui.text(secret));
  assert.equal(screens.at(-2).erased, true);
  assert(!JSON.stringify(screens).includes('fixture-only-token'));
  const confirm = lastButton('✅ Konfirmasi');
  staff = false;
  await click(confirm);
  assert.equal(accounts.all(0).length, 0);
  staff = true;
  await click(confirm);
  assert.equal(accounts.all(0).length, 1);
  await ui.callback({ ...stub, chat: { type: 'group' }, callbackQuery: { data: 'ec:admin' } });
});
