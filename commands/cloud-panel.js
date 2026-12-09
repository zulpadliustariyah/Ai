'use strict';

const PANEL_TTL = 30 * 60_000;

function createPanel(now) {
  const panels = new Map();
  const chatId = ctx => ctx.chat?.id ?? ctx.from.id;
  const message = ctx => ctx.callbackQuery?.message;
  const format = m => m?.photo?.length ? 'photo' : typeof m?.text === 'string' ? 'text' : null;
  const description = err => err?.response?.description || err?.description || '';

  function current(ctx) {
    const saved = panels.get(chatId(ctx));
    if (saved?.until > now()) return saved;
    panels.delete(chatId(ctx));
    const from = message(ctx);
    if (from?.message_id && format(from) && !from.has_protected_content) return { id: from.message_id, type: format(from) };
  }

  function remember(ctx, id, type) {
    if (!id) return;
    const time = now();
    for (const [key, panel] of panels) if (panel.until <= time) panels.delete(key);
    panels.set(chatId(ctx), { id, type, until: time + PANEL_TTL });
  }

  async function retire(ctx, panel) {
    if (!panel?.id) return;
    try { await ctx.telegram.deleteMessage(chatId(ctx), panel.id); }
    catch {
      try { await ctx.telegram.editMessageReplyMarkup(chatId(ctx), panel.id, undefined, { inline_keyboard: [] }); }
      catch { /* Telegram can reject edits to an expired panel. */ }
    }
  }

  async function render(ctx, type, content, options) {
    const panel = current(ctx);
    const from = message(ctx);
    const tg = ctx.telegram;
    const inlineText = !panel && format(from) === 'text' && ctx.editMessageText;
    const canEdit = type === 'text' ? (panel?.type === 'text' && (tg?.editMessageText ||
      (panel.id === from?.message_id && ctx.editMessageText))) || inlineText : panel && tg?.editMessageMedia;
    if (canEdit) {
      try {
        let edited;
        if (type === 'photo') {
          const { caption, ...keyboard } = options;
          edited = await tg.editMessageMedia(chatId(ctx), panel.id, undefined, { type: 'photo', media: content, caption }, keyboard);
        } else if (panel && tg?.editMessageText) {
          edited = await tg.editMessageText(chatId(ctx), panel.id, undefined, content, options);
        } else edited = await ctx.editMessageText(content, options);
        remember(ctx, edited?.message_id || panel?.id, type);
        return edited;
      } catch (err) {
        const error = description(err);
        if (/message is not modified/i.test(error)) {
          remember(ctx, panel?.id, type);
          return;
        }
        // A timeout or rate limit can leave the last edit applied. Don't send a second panel.
        if (panel && !/message (?:to edit not found|can.t be edited)|there is no (?:text|media)|can.t change/i.test(error)) return;
      }
    }
    const sent = type === 'photo' ? await ctx.replyWithPhoto(content, options) : await ctx.reply(content, options);
    remember(ctx, sent?.message_id, type);
    if (sent?.message_id && panel && sent.message_id !== panel.id) await retire(ctx, panel);
    return sent;
  }

  return { text: (ctx, content, options) => render(ctx, 'text', content, options),
    photo: (ctx, content, options) => render(ctx, 'photo', content, options) };
}

module.exports = { createPanel };
