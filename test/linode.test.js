'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWizard } = require('../commands/linode');
const { createClient } = require('../services/linode');
const settings = require('../settings');

function setup({
  max = 8, forcedBackups = false, unknown = false, quoteChanges = false, rejection,
  useSettings = false, failPasswordDelivery = false, revokeDuringCreate = false, managed = false,
} = {}) {
  const calls = [];
  const messages = [];
  const audit = [];
  const allowed = new Set([1, 2]);
  let changed = false;
  const region = { id: 'id-cgk', label: 'Jakarta', status: 'ok', site_type: 'core', capabilities: ['Linodes', 'Backups'] };
  const plan = {
    id: 'nanode', label: 'Nanode 1 GB', vcpus: 1, memory: 1024, disk: 25600, transfer: 1000,
    price: { monthly: 5, hourly: 0.0075 },
    region_prices: [{ id: 'id-cgk', monthly: 6, hourly: 0.009 }],
    addons: { backups: { price: { monthly: 2, hourly: 0.003 } } },
  };
  const available = { available: true, region: 'id-cgk' };
  const image = { id: 'linode/debian13', label: 'Debian 13', is_public: true, status: 'available', size: 2500 };
  const cfg = { token: 'fixture_token', max };
  const account = { id: 'managed-id', name: 'Linode Jakarta', enabled: true, health: 'healthy', provider: 'linode' };
  let revision = 'encrypted-revision-1';
  const cloud = { configuration: { linodeLimit: () => max }, accounts: {
    all: () => [account, { ...account, id: 'disabled', name: 'Akun nonaktif', enabled: false }],
    credential: (_, id) => { assert.equal(id, account.id); return { token: cfg.token, sealed: revision }; },
  } };
  const db = { isAdmin: async uid => allowed.has(uid), logAudit: async entry => audit.push(entry) };
  const apiFor = token => createClient(token, async (url, request) => {
    const path = url.pathname;
    const page = Number(url.searchParams.get('page') || 1);
    const data = (items, pages = 1) => ({ data: items, pages });
    calls.push({ path, request, page });
    let result;
    switch (path) {
      case '/v4/account': result = { balance: 0, balance_uninvoiced: 0.6, last_name: 'private_fixture' }; break;
      case '/v4/account/settings': result = { backups_enabled: forcedBackups }; break;
      case '/v4/account/availability': result = data([{ region: 'id-cgk', available: ['Linodes'] }]); break;
      case '/v4/regions': result = data([region, { ...region, id: 'us-east', label: 'Unavailable region' }]); break;
      case '/v4/regions/id-cgk/availability':
        result = [{ ...available, plan: 'nanode' }, { ...available, plan: 'expensive' }, { ...available, plan: 'sold-out', available: false }];
        break;
      case '/v4/linode/types':
        if (page === 1) result = data([{ ...plan, id: 'expensive', label: 'Expensive', region_prices: [], price: { monthly: 300, hourly: 1 } }], 2);
        else {
          result = data([changed ? { ...plan, region_prices: [{ id: 'id-cgk', monthly: 7, hourly: 0.01 }] } : plan,
            { ...plan, id: 'sold-out', label: 'Sold out' }], 2);
          changed = quoteChanges;
        }
        break;
      case '/v4/images':
        result = data([image, { ...image, label: 'Region mismatch', regions: [{ region: 'us-east', status: 'available' }] },
          { ...image, label: 'Deprecated image', deprecated: true }]);
        break;
      case '/v4/linode/instances':
        if (unknown) throw new Error('Connection lost after request');
        if (rejection) return new Response(JSON.stringify({ errors: [{ reason: rejection }] }), { status: 403 });
        if (revokeDuringCreate) allowed.delete(1);
        result = { id: 123, ipv4: ['192.0.2.12'], status: 'provisioning' };
        break;
      default: assert.fail(path);
    }
    const needsAuth = path.startsWith('/v4/account') || path === '/v4/linode/instances';
    assert.equal(request.headers.Authorization, needsAuth ? 'Bearer fixture_token' : undefined);
    return new Response(JSON.stringify(result));
  });
  const wizard = createWizard({ database: db, getConfig: useSettings ? undefined : () => managed ? null : cfg,
    getCloud: () => managed ? cloud : null, apiFor });
  async function action(data, id = 1, type = 'private') {
    const send = method => async (text, extra) => {
      if (method === 'reply' && failPasswordDelivery && /^🔐 Akses VPS/.test(text)) throw new Error(text);
      messages.push({ method, id, type, text, extra });
    };
    const ctx = {
      from: { id }, chat: { id, type }, reply: send('reply'),
      editMessageText: send('edit'), answerCbQuery: send('answer'),
    };
    if (data) ctx.callbackQuery = { data };
    await wizard.handle(ctx);
  }
  const last = () => messages.at(-1);
  const find = pattern => last().extra?.reply_markup.inline_keyboard.flat().find(button => pattern.test(button.text))?.callback_data;
  const post = () => calls.filter(call => call.request.method === 'POST');

  async function review() {
    await action();
    if (managed) {
      assert.equal(find(/nonaktif/), undefined);
      assert.equal(calls.length, 0);
      await action(find(/Linode Jakarta/));
    }
    assert.equal(find(/Unavailable/), undefined);
    await action(find(/Jakarta/));
    assert.equal(find(/expensive|sold out/i), undefined);
    assert.ok(find(/Nanode.*\$6\.00/), 'pick by regional price');
    await action(find(/Nanode/));
    assert.equal(find(/Deprecated|mismatch/), undefined);
    await action(find(/Debian 13/));
  }
  return { calls, messages, action, last, find, review, post, allowed, audit, rotate: () => { revision += 'changed'; } };
}

test('Linode runs with a Telegram-managed account and rejects confirmation after its token is rotated', async () => {
  const revoked = setup({ managed: true });
  await revoked.review();
  assert.match(revoked.last().text, /Akun: Linode Jakarta/);
  revoked.rotate();
  await revoked.action(revoked.find(/Buat VPS berbayar/));
  assert.match(revoked.last().text, /token, atau batas biaya berubah/);
  assert.equal(revoked.post().length, 0);
  const active = setup({ managed: true });
  await active.review();
  await active.action(active.find(/Buat VPS berbayar/));
  assert.equal(active.post().length, 1);
  assert.match(active.audit[0].detail, /akun managed-id/);
  assert.doesNotMatch(JSON.stringify(active.messages), /fixture_token|encrypted-revision/);
});

test('admin selects available region, plan and OS; concurrent confirmation creates one VPS', async () => {
  const f = setup();
  await f.action('lv:open', 3);
  assert.match(f.last().text, /Khusus admin/);
  await f.action(undefined, 1, 'group');
  assert.match(f.last().text, /chat pribadi/);
  assert.equal(f.calls.length, 0);
  await f.review();
  assert.match(f.last().text, /1 GB RAM · 1 vCPU · 25 GB disk/);
  assert.match(f.last().text, /\$0\.009\/jam · \$6\.00\/bulan/);
  assert.doesNotMatch(f.last().text, /private_fixture/);
  const confirmation = f.find(/Buat VPS berbayar/);
  await f.action(confirmation, 2);
  assert.match(f.last().text, /kedaluwarsa/);
  assert.equal(f.post().length, 0);
  assert.ok(!f.messages.some(message => message.extra?.protect_content));
  await Promise.all([f.action(confirmation), f.action(confirmation)]);
  assert.equal(f.post().length, 1);
  const body = JSON.parse(f.post()[0].request.body);
  assert.deepEqual(body, {
    label: body.label, region: 'id-cgk', type: 'nanode', image: 'linode/debian13', booted: true,
    backups_enabled: false, root_pass: body.root_pass,
  });
  assert.match(body.label, /^apxid-[a-f0-9]{16}$/);
  assert.match(body.root_pass, /^(?=.*[A-Z])(?=.*[a-z])(?=.*[0-9])(?=.*[!])[A-Za-z0-9_!\-]{32,128}$/);
  const credentials = f.messages.filter(message => message.text?.includes(body.root_pass));
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].method, 'reply');
  assert.equal(credentials[0].id, 1);
  assert.equal(credentials[0].type, 'private');
  assert.equal(credentials[0].extra.protect_content, true);
  assert.match(credentials[0].text, /User: root/);
  assert.match(f.last().text, /ID 123[\s\S]*192\.0\.2\.12[\s\S]*provisioning/);
  assert.equal(f.audit.length, 1);
  await f.action(confirmation);
  assert.equal(f.post().length, 1);
  assert.doesNotMatch(JSON.stringify([f.messages, f.audit]), /fixture_token/);
  assert.ok(!JSON.stringify(f.audit).includes(body.root_pass));
});

test('revoked admin and an account backup cost over budget cannot provision', async () => {
  const f = setup();
  await f.review();
  f.allowed.delete(1);
  await f.action(f.find(/Buat VPS berbayar/));
  assert.match(f.last().text, /Khusus admin/);
  assert.equal(f.post().length, 0);

  const capped = setup({ max: 7, forcedBackups: true });
  await capped.action();
  await capped.action(capped.find(/Jakarta/));
  assert.match(capped.last().text, /termasuk backup wajib/);
  assert.equal(capped.find(/Nanode/), undefined);
  assert.equal(capped.post().length, 0);
});

test('requires confirmation again when regional price changes and never retries an uncertain POST', async () => {
  const f = setup({ unknown: true, quoteChanges: true });
  await f.review();
  const old = f.find(/Buat VPS berbayar/);
  await f.action(old);
  assert.match(f.last().text, /Harga atau pengaturan backup berubah/);
  assert.match(f.last().text, /\$7\.00\/bulan/);
  assert.equal(f.post().length, 0);
  const current = f.find(/Buat VPS berbayar/);
  await f.action(old);
  assert.match(f.last().text, /kedaluwarsa/);
  await f.action(current);
  const { label, root_pass: password } = JSON.parse(f.post()[0].request.body);
  assert.match(f.last().text, new RegExp(`belum diketahui.*${label}`));
  assert.ok(!JSON.stringify(f.messages).includes(password));
  await f.action(current);
  assert.equal(f.post().length, 1);
});

test('provider quota and payment failures produce actionable messages without relaying raw reasons', async () => {
  for (const [reason, expected] of [
    ['Quota limit reached (private_fixture)', /Kuota atau kapasitas/],
    ['Billing account suspended (private_fixture)', /status pembayaran/],
  ]) {
    const f = setup({ rejection: reason });
    await f.review();
    await f.action(f.find(/Buat VPS berbayar/));
    assert.equal(f.post().length, 1);
    assert.equal(f.audit.length, 0);
    assert.match(f.last().text, expected);
    assert.doesNotMatch(f.last().text, /private_fixture/);
  }
});

test('reads token and the price cap from settings.js without requiring an SSH key', async (t) => {
  const previous = { token: settings.linodeToken, max: settings.linodeMaxMonthlyUsd };
  settings.linodeToken = ' fixture_token ';
  settings.linodeMaxMonthlyUsd = 8;
  t.after(() => {
    settings.linodeToken = previous.token;
    settings.linodeMaxMonthlyUsd = previous.max;
  });
  const f = setup({ useSettings: true });
  await f.review();
  await f.action(f.find(/Buat VPS berbayar/));
  assert.equal(f.post().length, 1);
  assert.ok(f.messages.some(message => message.extra?.protect_content));
});

test('a delivery failure or revoked role gives reset instructions without exposing the password or retrying creation', async () => {
  for (const options of [{ failPasswordDelivery: true }, { revokeDuringCreate: true }]) {
    const f = setup(options);
    await f.review();
    const confirm = f.find(/Buat VPS berbayar/);
    await f.action(confirm);
    assert.match(f.last().text, /Password root tidak terkirim.*Reset lewat Cloud Manager/);
    assert.equal(f.audit.length, 1);
    await f.action(confirm);
    assert.equal(f.post().length, 1);
    const { root_pass: password } = JSON.parse(f.post()[0].request.body);
    assert.ok(!JSON.stringify([f.messages, f.audit]).includes(password));
  }
});
