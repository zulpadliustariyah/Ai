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
  const message = ctx.callbackQuery?.message;
  const isCloudPhoto = message?.photo?.length && message.reply_markup?.inline_keyboard?.some(
    row => row.some(button => button.callback_data?.startsWith('ec:')));
  if (!hasHomePhoto(ctx) && !isCloudPhoto) return ctx;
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
