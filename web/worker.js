'use strict';

const { setTimeout: delay }=require('node:timers/promises');
const settings=require('../settings');
const { developer }=require('../services/developer/store');
const { readConfig,webhookKeys }=require('../services/developer/config');
const { createHooks }=require('../services/developer/webhooks');
const { system }=require('../services/cloud');

async function main() {
  const store=developer(),config=readConfig(process.env,settings);
  const hooks=createHooks({store,vault:webhookKeys(store),origins:config.hookOrigins});
  let stopped=false,cleanupAt=0;
  const controller=new AbortController();
  const stop=()=>{stopped=true;controller.abort();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  process.stdout.write('APXID webhook worker siap.\n');
  while (!stopped) {
    try {
      store.run(`INSERT INTO dev_service VALUES ('worker',?) ON CONFLICT(name) DO UPDATE SET heartbeat=excluded.heartbeat`,store.now());
      try {hooks.observeOrders(system());} catch { /* source can return on the next tick */ }
      await hooks.drain();
      if (store.now()>cleanupAt) {store.cleanup();cleanupAt=store.now()+60*60_000;}
    } catch {process.stderr.write('APXID worker belum dapat menyelesaikan antrean.\n');}
    await delay(5000,undefined,{signal:controller.signal}).catch(()=>{});
  }
  store.close();
}
if(require.main===module) main().catch(()=>{process.stderr.write('APXID worker gagal memulai.\n');process.exitCode=1;});
