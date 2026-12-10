'use strict';

const settings=require('../settings');
const db=require('../services/database');
const panel=require('../services/pterodactyl');
const { system:getCloud }=require('../services/cloud');
const { developer }=require('../services/developer/store');
const { createHooks }=require('../services/developer/webhooks');
const { readConfig, webhookKeys }=require('../services/developer/config');
const { createHttp }=require('../services/developer/http');

function start() {
  const store=developer();
  const config=readConfig(process.env,settings);
  const hooks=createHooks({store,vault:webhookKeys(store),origins:config.hookOrigins});
  const server=createHttp({store,db,panel,config,hooks,getCloud});
  server.on('error',err=>{
    if (err.code==='EADDRINUSE') process.stderr.write('Port APXID Web sudah digunakan; pilih allocation atau ubah APX_WEB_PORT.\n');
    else process.stderr.write('APXID Web tidak dapat membuka listener.\n');
    process.exitCode=1;store.close();
  });
  let dispatching=false;
  let cleanupAt=0;
  let timer;
  server.listen(config.port,config.host,()=>{
    process.stdout.write('APXID Web siap pada '+config.host+':'+server.address().port+' · /healthz\n');
    if (process.env.APX_WEBHOOK_EXTERNAL_WORKER!=='1') {
      timer=setInterval(async()=>{
        if (dispatching) return;
        dispatching=true;
        try {
          try {hooks.observeOrders(getCloud());} catch { /* user events can be scanned on the next tick */ }
          await hooks.drain();
          if (store.now()>cleanupAt) {store.cleanup(); cleanupAt=store.now()+60*60_000;}
        } catch { /* never print destination URLs or credentials */ }
        finally { dispatching=false; }
      },5000).unref();
    }
  });
  const stop=()=>{clearInterval(timer); server.close(()=>{if (!dispatching) store.close();});};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  return server;
}
if (require.main===module) {
  try { start(); } catch (err) { process.stderr.write('APXID Web startup gagal: '+(err.code || err.message)+'\n'); process.exitCode=1; }
}
module.exports={start};
