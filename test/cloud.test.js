'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Telegraf } = require('telegraf');
const { randomBytes, randomUUID } = require('node:crypto');
const { openStorage, vault } = require('../services/cloud/storage');
const { adapterFor } = require('../services/cloud/providers');
const { createAccounts } = require('../services/cloud/accounts');
const { createCommerce, quote } = require('../services/cloud/commerce');
const { fulfillOrders } = require('../services/cloud');
const legacyWallet = require('../services/database');
const depositService = require('../services/payments');
const { createConfiguration } = require('../services/cloud/configuration');
const { createDNS, recordInput, propagation } = require('../services/cloud/dns');
const { createUI } = require('../commands/cloud');
const { createPanel } = require('../commands/cloud-panel');
const { resolveCredentialKey } = require('../services/cloud/setup');
const { createExperience, matchOffers, csvCell } = require('../services/cloud/experience');
const { createApps } = require('../services/cloud/apps');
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

const scopedZone = 'a'.repeat(32);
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
    else if (p === '/client/v4/zones/' + scopedZone) {
      (state.zoneChecks ||= []).push(req.headers.authorization);
      data = { success: true, result: { id: scopedZone, name: 'scoped.example.test' } };
    }
    else if (p.startsWith('/client/v4/zones/z1/dns_records') || p.startsWith('/client/v4/zones/' + scopedZone + '/dns_records')) {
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
      if (state.zeetasi) {
        const actual = state.invoice.payable_amount + (state.verified ? 0 : 1);
        data = { success: true, paid: state.paidFlag ?? state.status === 'paid', status: state.status.toUpperCase(),
          order_id: state.referenceOverride || input.order_id,
          transaction: { transaction_id:'TX-TEST', amount: actual, paid_at: new Date().toISOString() },
          ...(state.includeInvoice && { data: { ...state.invoice, currency:'IDR', status: state.status.toUpperCase() } }),
        };
      } else data = { success: true, paid: state.status === 'paid', status: state.status,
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

test('Cloud callbacks open from the newest Telegram home photo even after an expired acknowledgement or stale edit', async t => {
  const calls = [];
  let messageId = 30;
  const server = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const method = req.url.split('/').at(-1);
    calls.push({ method, body });
    const error = method === 'answerCallbackQuery' && body.callback_query_id === 'expired' ?
      'Bad Request: query is too old and response timeout expired or query ID is invalid' :
      method === 'editMessageText' && body.message_id === 30 ? 'Bad Request: MESSAGE_ID_INVALID' : null;
    const result = method === 'sendMessage' || method === 'editMessageText' ?
      { message_id: body.message_id || messageId++, text:body.text } : true;
    res.setHeader('content-type','application/json');
    if (error) res.statusCode = 400;
    res.end(JSON.stringify(error ? { ok:false, error_code:400, description:error } : { ok:true, result }));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  let configured = true;
  const ui = createUI({ getSystem: () => {
    if (!configured) throw new Error('Fixture: old cloud DB unavailable');
    return { commerce: { catalog: async () => ({ items:[], status:[], disabled:false }) } };
  }, db:{ isAdmin:async()=>false } });
  const bot = new Telegraf('1:fixture',{ telegram:{ apiRoot:'http://127.0.0.1:'+server.address().port } });
  bot.botInfo = { id:1, is_bot:true, first_name:'APXID', username:'fixture_bot' };
  bot.on('callback_query', ui.callback);
  const callback = (id,data,message,queryId) => bot.handleUpdate({
    update_id:id, callback_query:{ id:queryId || 'query'+id, data, chat_instance:'fixture',
      from:{ id:7,is_bot:false,first_name:'Buyer' },
      message:{ chat:{ id:7,type:'private',first_name:'Buyer' }, date:Math.floor(Date.now()/1000), ...message },
    },
  });

  await callback(1,'ec:home',{ message_id:10, text:'Toko' });
  assert(calls.some(({ method,body }) => method === 'editMessageText' && body.message_id === 10));
  await callback(2,'ec:tiers',{ message_id:20, photo:[{ file_id:'fixture-id' }], caption:'🔥 APXID · Cloud Control' },'expired');
  assert(calls.some(({ method,body }) => method === 'answerCallbackQuery' && body.callback_query_id === 'expired'));
  assert(calls.some(({ method,body }) => method === 'sendMessage' && /Paket VPS Civo/.test(body.text)));
  assert.deepEqual(calls.filter(c => c.method === 'deleteMessage').map(c => c.body.message_id),[10,20]);

  configured=false;
  await callback(3,'ec:home',{ message_id:30, text:'Paket VPS Civo' });
  assert(calls.some(({ method,body }) => method === 'editMessageText' && body.message_id === 30));
  assert(calls.some(({ method,body }) => method === 'sendMessage' && /Pilih layanan cloud/.test(body.text)));
});

test('a slow catalog has a loading screen and retry, and late inventory cannot replace the menu after Back', async () => {
  const screens = [];
  const requests = [];
  let signalLoading;
  let loading = new Promise(resolve => { signalLoading = resolve; });
  const ui = createUI({ getSystem: () => ({ commerce:{ catalog:() => new Promise(resolve => requests.push(resolve)) } }),
    db:{ isAdmin:async()=>false }, catalogLoadingMs:3, catalogWaitMs:40 });
  const show = async (text,opts) => {
    screens.push({ text,opts });
    if (/Memuat katalog VPS/.test(text)) signalLoading();
  };
  const click = data => ui.callback({ from:{ id:7 },chat:{ type:'private' },callbackQuery:{ data,message:{text:'Before'} },
    answerCbQuery:async()=>{},editMessageText:show,reply:show });
  const waiting = click('ec:tiers');
  await loading;
  assert.match(screens.at(-1).text,/Memuat katalog VPS/);
  await waiting;
  assert.match(screens.at(-1).text,/Civo belum selesai/);
  const retry = screens.at(-1).opts.reply_markup.inline_keyboard.flat().find(b => /Coba lagi/.test(b.text));

  loading = new Promise(resolve => { signalLoading = resolve; });
  const secondAttempt = click(retry.callback_data);
  await loading;
  await click('ec:home');
  await secondAttempt;
  requests.forEach(resolve => resolve({ items:[], status:[], disabled:false }));
  assert.match(screens.at(-1).text,/Pilih layanan cloud/);
});

sqliteTest('pending inventory is shared across clicks and fetches Civo regions in bounded batches', async () => {
  const store = openStorage(':memory:');
  try {
    let now = 0;
    let active = 0;
    let peak = 0;
    const requested = [];
    let releaseFirst;
    const first = new Promise(resolve => { releaseFirst = resolve; });
    const accounts = createAccounts({ store, vault:vault(randomBytes(32).toString('hex')), now:() => now, adapter:() => ({
      validate:async() => ({ account:'fixture-account' }),
      regions:async() => ['A','B','C'].map(code => ({ code })),
      inventory:async region => {
        requested.push(region);
        peak = Math.max(peak, ++active);
        if (region !== 'C') await first;
        active--;
        return { state:'AVAILABLE', region };
      },
    }) });
    const draft = await accounts.validateDraft({owner:0,provider:'civo',token:'fixture-secret',actor:5});
    accounts.save(0,'civo','Fixture',draft.sealed,draft.info,draft.id,5);
    const firstRequest = accounts.inventory(draft.id);
    await Promise.resolve();
    assert.deepEqual(requested,['A','B']);
    now += 65_000;
    const retry = accounts.inventory(draft.id);
    releaseFirst();
    assert.deepEqual(await firstRequest, await retry);
    assert.deepEqual(requested,['A','B','C']);
    assert.equal(peak,2);
  } finally { store.close(); }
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
  old.exec('DROP TABLE cloud_app_jobs; DROP TABLE warranty_checks; DROP TABLE cloud_access_sends; DROP TABLE cloud_settings; DROP TABLE rdp_setups; DROP TABLE support_messages; DROP TABLE support_tickets; DROP TABLE cloud_announcements; DROP TABLE service_aliases; DROP TABLE cloud_preferences; DROP TABLE instance_watch; DROP TABLE care_outbox; DROP TABLE order_notices; DROP TABLE catalog_favorites; PRAGMA user_version=3;');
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

sqliteTest('settings.js supplies QRIS to Cloud Store; one click opens both products, override cannot strand invoices', async t => {
  const f = await fixture(t);
  const env = { ...process.env, DB_DIR: path.dirname(f.filename), CLOUD_DB_PATH: f.filename + '.default',
    CLOUD_CREDENTIAL_KEY: f.key, OWNER_IDS: '5' };
  delete env.APEXID_API_KEY;
  const child = spawnSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict');
    const settings=require('./settings');
    settings.payment={...settings.payment,apiKey:'qr-from-settings-fixture',enabled:true,baseUrl:'https://example.test'};
    const {configuration}=require('./services/cloud').system({initialize:true});
    assert.equal(configuration.apiKey(),'qr-from-settings-fixture');
    assert.equal(configuration.gatewayStatus().source,'server');
  `], { cwd: path.join(__dirname, '..'), env, encoding:'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const cfg = createConfiguration({ store:f.store, vault:vault(f.key), audit:f.accounts.audit,
    isOwner:async uid=>uid===5, isAdmin:async uid=>uid===5, gatewayAvailable:()=>true,
    defaults:{apiKey:'qr-from-settings-fixture'}, probeKey:async ()=>true });
  const ui = createUI({ getSystem:()=>({configuration:cfg}), db:{ isAdmin:async uid=>uid===5,isOwner:async uid=>uid===5 } });
  const screen = async (data, uid = 5) => {
    const res = [];
    const show = async (body, {reply_markup}) => res.push({body,buttons:reply_markup.inline_keyboard.flat()});
    await ui.callback({ from:{id:uid},chat:{type:'private'},callbackQuery:{data},answerCbQuery:async()=>{},reply:show });
    return res.at(-1);
  };
  const before = await screen('ec:salesconfig');
  assert.match(before.body, /dari settings.js/);
  assert(!before.buttons.some(b => b.callback_data === 'ec:gatewaykey'));
  const toggle = before.buttons.find(b => b.callback_data === 'ec:saleflag:all:on');
  await screen(toggle.callback_data, 7);
  assert.equal(cfg.canSell('vps'), false);
  assert.match((await screen(toggle.callback_data)).body, /VPS: Aktif · RDP Linux: Aktif/);
  await cfg.saveGatewayKey(5, await cfg.prepareGatewayKey(5, 'qr-override-fixture'));
  const account = await f.add(0,'civo');
  f.store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)', 'test-pending', 7, account, '{}', 5000, 'pending', 1, null, 1);
  await assert.rejects(cfg.useDefaultGateway(5), /QRIS belum selesai/);
  assert.equal(cfg.apiKey(), 'qr-override-fixture');
  f.store.run("UPDATE orders SET state='expired' WHERE id='test-pending'");
  await cfg.useDefaultGateway(5);
  assert.equal(cfg.apiKey(), 'qr-from-settings-fixture');
  assert.equal(cfg.canSell('rdp'), true);
});

sqliteTest('Zone ID wizard stores scoped encrypted Cloudflare token and writes an idempotent quick subdomain', async t => {
  const f = await fixture(t);
  const dns = createDNS(f.accounts);
  const ui = createUI({ getSystem: () => ({accounts:f.accounts,dns}), db:{isAdmin:async()=>false} });
  let screen, removed = false;
  const input = {from:{id:7},chat:{type:'private'},state:{},answerCbQuery:async()=>{},deleteMessage:async()=>{removed=true;},
    reply:async(body,opts)=>{screen={body,buttons:opts.reply_markup.inline_keyboard.flat()};}};
  const click = data => ui.callback({...input, callbackQuery:{data}});
  const enter = value => {
    const ctx = {...input,message:{text:value}};
    return ui.scrubToken(ctx, () => ui.text(ctx));
  };
  const pick = label => click(screen.buttons.find(b => b.text.includes(label)).callback_data);
  await click('ec:cfzone');
  await enter(scopedZone.toUpperCase());
  await enter('fixture-scoped-token');
  assert.equal(removed, true);
  assert.match(screen.body, /scoped.example.test/);
  assert(!screen.body.includes('fixture-scoped-token'));
  await pick('Konfirmasi');
  const [account] = f.accounts.all(7);
  assert.equal(JSON.parse(account.info).zone.id, scopedZone);
  assert.equal(f.store.all('SELECT * FROM encrypted_api_credentials').some(x=>x.envelope.includes('fixture-scoped-token')),false);
  await assert.rejects(dns.records(7,account.id,'z1'), /tidak terotorisasi/);
  await assert.rejects(dns.records(8,account.id,scopedZone), /tidak tersedia/);
  const rotation = await f.accounts.validateDraft({owner:7,id:account.id,provider:'cloudflare',actor:7,token:'fixture-rotated-token'});
  f.accounts.save(7,account.provider,account.name,rotation.sealed,rotation.info,rotation.id,7,rotation.original);
  assert.equal((await f.accounts.health(7,account.id,7)).health,'healthy');
  await pick('Buat subdomain');
  await pick('A · TTL 300');
  await enter('app 192.0.2.7');
  assert.match(screen.body, /Pratinjau subdomain/);
  assert.match(screen.body, /app.scoped.example.test/);
  await pick('Konfirmasi');
  assert.match(screen.body,/Cloudflare menerima record/);
  const choices = {name:'app',type:'A',content:'192.0.2.7',ttl:300};
  assert.equal((await dns.createOnce(7,7,account.id,scopedZone,choices)).unchanged,true);
  await assert.rejects(dns.createOnce(7,7,account.id,scopedZone,{...choices,ttl:60}), /nilai berbeda/);
  assert.equal(f.state.records.length,1);
  assert.equal(f.state.zoneChecks.at(-1), 'Bearer fixture-rotated-token');
});

sqliteTest('customer app jobs use only the paid VPS, pin SSH, protect secrets and block concurrent changes', async t => {
  const f = await fixture(t);
  const account = await f.add(0,'civo');
  const id = 'customer-vps';
  const insert = (order, paid, instance) => {
    f.store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)',order,7,account,JSON.stringify({product:'vps'}),5000,'active',1,paid,1);
    f.store.run('INSERT INTO cloud_instances VALUES (?,?,?,?,?,?)',order,instance.id,account,'TEST1','{}',null);
    f.state.instances.push(instance);
  };
  const real = {id:'app-1',status:'ACTIVE',public_ip:'93.184.216.34',hostname:'customer-vps'};
  insert(id,2,real);
  insert('unpaid',null,{...real,id:'app-2'});
  const callbacks = [];
  const commands = [];
  const messages = [];
  let fail = false;
  const queue = { canStart:()=>null, Job:class {}, submit:(job, fn)=>callbacks.push(()=>fn(job)) };
  const pin = 'SHA256:'+'A'.repeat(43);
  const apps = createApps({store:f.store,commerce:f.commerce,audit:f.accounts.audit,now:f.now,queue,
    connect: async ({host,hostFingerprint,password})=>{
      assert.equal(host,real.public_ip);
      assert.equal(hostFingerprint,pin);
      assert.equal(password,'private-ssh-password');
      return { close(){},run:async (script,{stdin})=>{commands.push({script,stdin});return {code:fail && stdin ? 1 : 0};} };
    }});
  const input = {username:'root',pin,target:await apps.target(7,id)};
  const notify = (...args)=>messages.push(args);
  await assert.rejects(apps.start(8,id,'rdp',input,'private-ssh-password'), /Pesanan tidak ditemukan/);
  await assert.rejects(apps.target(7,'unpaid','rdp'), /harus aktif/);
  const spoof = await apps.start(7,id,'rdp',{...input,target:{...input.target,publicIp:'93.184.216.35'}},'private-ssh-password',notify);
  await callbacks.shift()();
  assert.equal(apps.details(7,id,spoof.id).state,'rejected');
  assert.equal(commands.length,0);
  const first = await apps.start(7,id,'rdp',input,'private-ssh-password',notify);
  await assert.rejects(apps.start(7,id,'rdp',input,'private-ssh-password'), /masih berjalan/);
  await assert.rejects(f.commerce.instanceAction(7,id,'delete'), /instalasi/);
  assert.throws(()=>apps.orderForJob(8,first.id), /tidak ditemukan/);
  fail=true;
  await callbacks.shift()();
  assert.equal(apps.details(7,id,first.id).state,'review');
  assert(!messages.at(-1)[1]);
  apps.release(7,id,first.id);
  const second = await apps.start(7,id,'rdp',input,'private-ssh-password',notify);
  fail=false;
  await callbacks.shift()();
  assert.equal(apps.details(7,id,second.id).state,'ready');
  assert.match(messages.at(-1)[1], /apxrdp/);
  assert.match(commands.at(-1).script,/127\.0\.0\.1:3389/);
  assert(!commands.at(-1).script.includes(commands.at(-1).stdin.trim()));
  assert(!fs.readFileSync(f.filename).includes('private-ssh-password'));
  assert(!fs.readFileSync(f.filename).includes(commands.at(-1).stdin.trim()));
  await assert.rejects(apps.target(7,id,'rdp'), /sudah selesai/);
});

sqliteTest('guided RDP pricing uses the existing VPS rule and rechecks the selected image before activation', async t => {
  const f = await fixture(t);
  const civo = await f.add(0,'civo');
  f.state.images = [{id:'ubuntu-2404',name:'Ubuntu 24.04',state:'available',distribution:'ubuntu',version:'24.04'}];
  const size = 'g3.small';
  const choice = {accountId:civo,region:'TEST1',size,image:'ubuntu-2404'};
  await assert.rejects(f.commerce.rdpPriceDraft(5,choice,10000), /Harga VPS dasar/);
  f.commerce.setRule(5,civo,'TEST1',size,rule);
  await assert.rejects(f.commerce.rdpPriceDraft(99,choice,10000), /Akses khusus/);
  const draft = await f.commerce.rdpPriceDraft(5,choice,20000);
  assert.equal(draft.amounts.SUBSLOW, quote(rule,'SUBSLOW',30)+20000);
  await assert.rejects(f.commerce.savePriceDraft(5,await f.commerce.rdpPriceDraft(5,{...choice,image:'not-live'},20000)), /Stok/);
  await f.commerce.savePriceDraft(5,draft);
  const [vps] = (await f.commerce.catalog('SUBSLOW',30)).items;
  assert.equal(vps.amount, quote(rule,'SUBSLOW',30));
  const list = await f.commerce.catalog('SUBSLOW',30,false,'rdp',true);
  assert.equal(list.items[0].amount, vps.amount+20000);
  assert.equal(list.items[0].image,choice.image);
});

test('quick DNS accepts zone-relative or fully qualified names without duplicating the suffix', () => {
  const input = {type:'CNAME',content:'destination.example.test',ttl:1};
  const zone = 'example.test';
  assert.equal(recordInput('cloudflare',zone,{...input,name:'APP.example.test.'}).relative,'app');
  assert.equal(recordInput('cloudflare',zone,{...input,name:'example.test'}).relative,'@');
  assert.throws(()=>recordInput('cloudflare',zone,{...input,name:'else.invalid.'}), /di luar zona/);
});

sqliteTest('Pterodactyl, cPanel and Hermes job runners verify the target and select only their approved installer', async t => {
  const f = await fixture(t);
  const account = await f.add(0,'civo');
  const id = 'installer-test-order';
  const vm = {id:'installation-vm',status:'ACTIVE',public_ip:'93.184.216.34'};
  f.state.instances.push(vm);
  f.store.run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)',id,7,account,'{"product":"vps"}',8000,'active',1,2,2);
  f.store.run('INSERT INTO cloud_instances VALUES (?,?,?,?,?,?)',id,vm.id,account,'TEST1','{}',null);
  let run;
  let dns = true;
  const commands = [];
  const notifications = [];
  const pin = 'SHA256:' + 'B'.repeat(43);
  const apps = createApps({store:f.store,commerce:f.commerce,audit:f.accounts.audit,now:f.now,
    queue:{canStart:()=>null,Job:class{},submit:(job, fn)=>{run=()=>fn(job);}},
    resolve:async (domain, ip)=>{
      assert.equal(domain,'panel.example.com');
      assert.equal(ip,vm.public_ip);
      return dns;
    },
    connect:async ({host, hostFingerprint})=>{
      assert.equal(host,vm.public_ip);
      assert.equal(hostFingerprint,pin);
      return {close(){},run:async cmd=>{commands.push(cmd);return {code:0};}};
    },
    ptero:{
      preflight:async args=>{ assert.equal(args.hostFingerprint,pin); commands.push('panel-read-only'); return {blockers:[]}; },
      install:async (args,job,update)=>{ assert.equal(args.ssl,true); commands.push('panel-install'); update([{status:'run',title:'Verify HTTPS'}]); return {result:{status:'success'}}; },
    }});
  const options = {username:'root',pin,target:await apps.target(7,id),domain:'panel.example.com',email:'admin@panel.example.com'};
  const notify = (...args)=>notifications.push(args);
  dns=false;
  const blocked = await apps.start(7,id,'cpanel',options,'fixture-ssh',notify);
  await run();
  assert.equal(apps.details(7,id,blocked.id).stage,'dns');
  assert.deepEqual(commands,[]);
  dns=true;
  f.advance(10 * 60_000);
  for (const app of ['cpanel','hermes','ptero']) {
    const row = await apps.start(7,id,app,options,'fixture-ssh',notify);
    await run();
    assert.equal(apps.details(7,id,row.id).state,'ready');
  }
  assert.match(commands[0], /set -- 'check'/);
  assert.match(commands[1], /securedownloads\.cpanel\.net\/latest/);
  assert.match(commands[3], /runuser -u apx-hermes/);
  assert.match(commands[3], /--no-gateway-service/);
  assert.deepEqual(commands.slice(4), ['panel-read-only','panel-install']);
  assert.match(notifications.at(-1)[1], /Admin: apxowner\nSandi: /);
  assert(!JSON.stringify(apps.history(7,id)).includes(notifications.at(-1)[1].split('Sandi: ').at(-1)));
});

sqliteTest('Zeetasi top-level order_id recovers a reviewed payment and automatically creates VPS/RDP exactly once', async t => {
  const f = await fixture(t);
  const id = await f.add(0, 'civo');
  f.state.images = [{ id:'noble',state:'available',name:'Ubuntu 24.04',distribution:'ubuntu',version:'24.04' }];
  const desktop = createRdp({store:f.store,vault:vault(f.key),now:f.now});
  const commerce = createCommerce({store:f.store,accounts:f.accounts,gateway:f.gateway,vault:vault(f.key),now:f.now,
    rdp:desktop,salesEnabled:true,rdpSalesEnabled:true});
  commerce.setRule(5,id,'TEST1','g3.small',{...rule,rdpImage:'noble',rdpSurcharge:20000});
  const key = utils.generateKeyPairSync('ed25519').public;
  for (const product of ['vps','rdp']) {
    const [offer] = (await commerce.catalog('MEDIUM',30,false,product)).items;
    const orderId = randomUUID();
    f.state.zeetasi=true;
    f.state.includeInvoice=product==='rdp';
    f.state.status='paid';
    f.state.paidFlag=false;
    await commerce.invoice(7,orderId,offer,'buyer-cloud',key);
    await commerce.sync(orderId,7);
    await fulfillOrders({commerce});
    assert.equal(commerce.order(orderId).state, 'pending', 'Explicit paid flag is required');
    f.state.paidFlag=true;
    f.state.referenceOverride='wrong-investment-ref';
    assert.equal((await commerce.sync(orderId,7)).order.state, 'payment_review');
    delete f.state.referenceOverride;
    f.state.verified=false;
    assert.equal((await commerce.sync(orderId,7)).order.state, 'payment_review');
    f.advance(600001);
    assert(commerce.reviewsDue().some(r=>r.id===orderId));
    f.state.verified=true;
    const confirmations = await Promise.all([commerce.sync(orderId,7), commerce.sync(orderId,7)]);
    assert.equal(confirmations.filter(r=>r.changed).length,1);
    await Promise.all([fulfillOrders({commerce}), fulfillOrders({commerce})]);
    assert.equal(commerce.order(orderId).state,'active');
    assert.equal(f.state.creates.filter(x=>String(x.tags).includes(orderId)).length,1);
    assert.equal(f.store.get("SELECT COUNT(*) AS n FROM order_notices WHERE order_id=? AND kind='receipt'",orderId).n,1);
    if (product === 'rdp') assert.match(f.state.creates.at(-1).script,/xrdp/);
  }
});

sqliteTest('shared wallet resumes a persisted debit after interruption, provisions without QRIS, and can refund known stock failure', async t => {
  const f = await fixture(t);
  const customer = 925601;
  await legacyWallet.createUser({telegramId:customer});
  await legacyWallet.addBalance(customer,500000);
  const cloudId = await f.add(0,'civo');
  let interrupt = true;
  const wire = {
    charge: async (...args) => {
      const result = await legacyWallet.cloudWalletPayment(...args);
      if (interrupt) { interrupt=false; throw new Error('Interrupted after durable debit'); }
      return result;
    },
    refund: (uid,id,amount) => legacyWallet.cloudWalletPayment(uid,id,amount,true),
  };
  const options = {store:f.store,accounts:f.accounts,vault:vault(f.key),gateway:f.gateway,now:f.now,wallet:wire,
    canSell:(_, method) => method !== 'qris'};
  const commerce = createCommerce(options);
  commerce.setRule(5,cloudId,'TEST1','g3.small',rule);
  const [offer] = (await commerce.catalog('SUBSLOW',30)).items;
  assert.deepEqual(commerce.checkoutMethods('vps',offer.amount),{wallet:true,qris:false});
  const id=randomUUID();
  await assert.rejects(commerce.payWallet(customer,id,offer,'wallet-cloud'),/Interrupted/);
  assert.equal(commerce.order(id).state,'wallet_pending');
  assert.equal(await legacyWallet.getBalance(customer),500000-offer.amount);
  const reopened=createCommerce(options);
  await fulfillOrders({commerce:reopened});
  assert.equal(reopened.order(id).state,'active');
  assert.equal(await legacyWallet.getBalance(customer),500000-offer.amount);
  assert.equal(f.state.creates.length,1);
  assert.equal(f.state.invoices,undefined);
  assert.equal(JSON.parse(f.store.get('SELECT payload FROM order_notices WHERE order_id=?',id).payload).method,'Saldo Bot');

  const next=randomUUID();
  await Promise.all([reopened.payWallet(customer,next,offer,'wallet-next'),reopened.payWallet(customer,next,offer,'wallet-next')]);
  f.state.quotaBroken=true;
  await fulfillOrders({commerce:reopened});
  assert.equal(reopened.order(next).state,'stock_review');
  await assert.rejects(reopened.refundWallet(7,next),/Pesanan tidak ditemukan/);
  await Promise.allSettled([reopened.refundWallet(customer,next),reopened.refundWallet(customer,next)]);
  assert.equal(reopened.order(next).state,'refunded');
  assert.equal(f.state.creates.length,1);
  assert.equal(await legacyWallet.getBalance(customer),500000-offer.amount);
  const history=await legacyWallet.getWalletHistory(customer);
  assert.equal(history.filter(h=>h.reference===next&&h.type==='cloud_refund').length,1);
  assert.equal(history.filter(h=>h.reference===id&&h.type==='cloud_purchase').length,1);
});

sqliteTest('wallet debit decline is stable after top-up and concurrent legacy spends cannot overdraw', async () => {
  const customer=925602;
  await legacyWallet.createUser({telegramId:customer});
  const old=randomUUID();
  assert.equal((await legacyWallet.cloudWalletPayment(customer,old,6000)).ok,false);
  await legacyWallet.addBalance(customer,10000);
  assert.equal((await legacyWallet.cloudWalletPayment(customer,old,6000)).ok,false);
  const results=await Promise.all([
    legacyWallet.cloudWalletPayment(customer,randomUUID(),6000),
    legacyWallet.deductBalance(customer,6000,{type:'purchase'}),
  ]);
  assert.equal(results.filter(x=>x.ok).length,1);
  assert.equal(await legacyWallet.getBalance(customer),4000);
});

sqliteTest('Zeetasi deposit verifies invoice binding and credits the shared wallet once across repeated status checks', async t => {
  const f=await fixture(t);
  const customer=925603;
  await legacyWallet.createUser({telegramId:customer});
  f.state.zeetasi=true;
  const { deposit }=await depositService.createDepositInvoice({telegramId:customer,amount:25000});
  f.state.status='paid';
  f.state.verified=false;
  assert.match((await depositService.checkAndSync(deposit.id)).error,/belum cocok/);
  assert.equal(await legacyWallet.getBalance(customer),0);
  f.state.verified=true;
  let notices=0;
  const tg={sendMessage:async()=>{notices++;}};
  await Promise.all([depositService.checkAndSync(deposit.id,tg),depositService.checkAndSync(deposit.id,tg)]);
  await legacyWallet.creditDepositOnce(customer,deposit.reference,deposit.amount);
  assert.equal(await legacyWallet.getBalance(customer),25000);
  assert.equal(notices,1);
  assert.equal((await legacyWallet.getDeposit(deposit.id)).status,'paid');
});
