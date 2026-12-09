'use strict';

const HOME_TITLE = '🔥 APXID · Cloud Control';

function hasHomePhoto(ctx) {
  const message = ctx.callbackQuery?.message;
  return Boolean(message?.photo?.length && message.caption?.startsWith(HOME_TITLE));
}

async function retireMessage(ctx) {
  try {
    await ctx.deleteMessage();
  } catch (_) {
    // Older messages may no longer be deletable, but their buttons can be cleared.
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
  }
}

function withHomePhotoNavigation(ctx) {
  if (!hasHomePhoto(ctx)) return ctx;
  const adapted = Object.create(ctx);
  let replacement;
  adapted.editMessageText = async (text, extra) => {
    if (replacement) return ctx.telegram.editMessageText(ctx.chat.id, replacement.message_id, undefined, text, extra);
    replacement = await ctx.reply(text, extra);
    await retireMessage(ctx);
    return replacement;
  };
  return adapted;
}

module.exports = { HOME_TITLE, hasHomePhoto, retireMessage, withHomePhotoNavigation };
