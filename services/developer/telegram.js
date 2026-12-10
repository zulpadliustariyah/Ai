'use strict';

const { developer, MINUTE }=require('./store');
const { readConfig }=require('./config');
const { drainCheckouts }=require('./jobs');
const db=require('../database');

function createPortalCommand({ getStore=developer, legacy=db, getConfig=()=>readConfig() }={}) {
  return async function portal(ctx) {
    if (ctx.chat?.type!=='private' || !ctx.from) {
      return ctx.reply('Buka chat pribadi dengan bot lalu kirim /devportal.');
    }
    const config=getConfig();
    if (!config.base) return ctx.reply('Developer Portal belum diaktifkan oleh admin.');
    if (await legacy.isBlacklisted(ctx.from.id)) return;
    const local=getStore();
    if (local.limit([['telegram-login:'+ctx.from.id,MINUTE,3]])) return ctx.reply('Tunggu satu menit sebelum membuat kode lagi.');
    const code=local.issueLogin(ctx.from.id);
    return ctx.reply('🔐 Masuk APXID Developer Portal\n\nKode satu kali (5 menit):\n'+code+
      '\n\nTempel hanya di portal yang Anda buka sendiri. Jangan bagikan kode ini kepada siapa pun.',
    { protect_content:true,reply_markup:{inline_keyboard:[[{text:'Buka Developer Portal',url:config.base.origin+'/portal'}]]} });
  };
}

function startDeveloperBot() {
  if (!process.env.APX_WEB_PUBLIC_URL) return;
  let running=false;
  const tick=async()=>{
    if (running) return;
    running=true;
    try {
      const local=developer();
      local.run(`INSERT INTO dev_service VALUES ('bot',?) ON CONFLICT(name) DO UPDATE SET heartbeat=excluded.heartbeat`,local.now());
      await drainCheckouts(local,require('../cloud').system(),db);
    } catch { /* no request data is emitted; queued jobs persist */ }
    finally { running=false; }
  };
  void tick();
  const timer=setInterval(tick,8000);
  timer.unref();
  return ()=>clearInterval(timer);
}

module.exports={createPortalCommand,startDeveloperBot};
