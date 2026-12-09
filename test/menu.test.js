'use strict';

const { mkdtempSync, rmSync, readFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DB_DIR = mkdtempSync(join(tmpdir(), 'apxid-menu-test-'));
const db = require('../services/database');
const { handleStart } = require('../commands/start');
const { handleCallback } = require('../handlers/callback');

test.after(() => rmSync(process.env.DB_DIR, { recursive: true, force: true }));

test('start, color changes, photo-to-text navigation and return to the new menu', async () => {
  await db.init();
  await db.write('admins', [{ telegramId: 52 }]);
  const results = [];
  const photo = async ({ source }, extra) => {
    assert.equal(readFileSync(source).readUInt16BE(0), 0xffd8);
    const message = { photo: [{}], message_id: results.length + 1, ...extra };
    results.push(message);
    return message;
  };
  const ctx = {
    from: { id: 52, first_name: '<APX & ID>' },
    chat: { type: 'private' },
    message: { text: '/start' },
    replyWithPhoto: photo,
    async reply(text, extra) {
      const message = { text, message_id: results.length + 1, ...extra };
      results.push(message);
      return message;
    },
    async answerCbQuery() {},
    async editMessageCaption(caption, extra) { Object.assign(this.callbackQuery.message, { caption, ...extra }); },
    async deleteMessage() { this.callbackQuery.message.deleted = true; },
    async editMessageText() { assert.fail('Telegram cannot change a photo into a text message'); },
  };
  await handleStart(ctx);
  const first = results.at(-1);
  assert.match(first.caption, /🔥 APXID.*\n\nHalo, <APX & ID>!/);
  const buttons = () => first.reply_markup.inline_keyboard.flat();
  const styleBefore = buttons().find(b => b.callback_data === 'menu_claim').style;
  assert.ok(buttons().some(b => b.callback_data === 'lv:open'));
  assert.ok(!buttons().some(b => b.callback_data === 'ec:admin'));
  assert.ok(!buttons().some(b => b.callback_data === 'own_dashboard'));
  ctx.callbackQuery = { data: 'menu_theme_1', message: first };
  await handleCallback(ctx);
  assert.notEqual(buttons().find(b => b.callback_data === 'menu_claim').style, styleBefore);
  assert.equal(results.length, 1);

  ctx.callbackQuery = { data: 'menu_about', message: first };
  await handleCallback(ctx);
  assert.equal(first.deleted, true);
  const about = results.at(-1);
  assert.match(about.text, /Tentang APXID/);
  ctx.callbackQuery = { data: 'menu_home', message: about };
  await handleCallback(ctx);
  assert.equal(about.deleted, true);
  assert.ok(results.at(-1).photo);

  delete ctx.callbackQuery;
  ctx.from.id = 53;
  await handleStart(ctx);
  assert.ok(!results.at(-1).reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'lv:open'));
});

test('private admin Settings is the cloud token entry point and initializes a new key without manual configuration',
  { skip: Number(process.versions.node.split('.')[0]) < 22 }, async () => {
    const body = [];
    let buttons = [];
    const f = join(process.env.DB_DIR, 'enterprise-cloud.sqlite.key');
    const render = async (text, opts) => {
      body.push(text);
      buttons = opts?.reply_markup?.inline_keyboard.flat() || [];
    };
    async function click(data, id, type = 'private') {
      await handleCallback({
        from: { id }, chat: { type }, callbackQuery: { data, message: { text: 'Settings' } },
        answerCbQuery: async text => { if (text) body.push(text); }, editMessageText: render, reply: render,
      });
    }
    await click('adm_settings',52,'group');
    assert(!buttons.some(b => b.callback_data === 'ec:admin'));
    await click('adm_settings',52);
    const entry = buttons.find(b => b.callback_data === 'ec:admin');
    assert.match(entry?.text, /API, Token & Cloud/);
    assert.equal(existsSync(f),false);
    await click(entry.callback_data,53);
    assert.match(body.at(-1), /Akses khusus admin/);
    assert.equal(existsSync(f),false);
    await click(entry.callback_data,52);
    assert.equal(existsSync(f),true);
    assert.match(body.at(-1), /Kunci penyimpanan disiapkan otomatis/);
    assert(buttons.some(b => b.callback_data === 'adm_settings'));
    await click(buttons.find(b => b.callback_data === 'ec:add:s').callback_data,52);
    assert(buttons.some(b => b.text === 'Civo Cloud'));
    assert(buttons.some(b => b.text === 'Linode / Akamai'));
  });
