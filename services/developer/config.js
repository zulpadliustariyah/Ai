'use strict';

const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const { randomBytes }=require('node:crypto');
const { vault }=require('../cloud/storage');
const { directory }=require('./store');

const loopback=value=>['::1','127.0.0.1','::ffff:127.0.0.1'].includes(value);
const localHostname=value=>['localhost','127.0.0.1','[::1]'].includes(value);
function readConfig(env=process.env,settings={}) {
  const rawPort=env.APX_WEB_PORT || env.SERVER_PORT || '3000';
  if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort)<1 || Number(rawPort)>65535) throw new Error('APX_WEB_PORT harus berada pada 1–65535.');
  const port=Number(rawPort),host=env.APX_WEB_HOST || '0.0.0.0';
  if (!net.isIP(host) && host!=='localhost') throw new Error('APX_WEB_HOST harus berupa alamat bind.');
  const local=env.APX_WEB_LOCAL_HTTP==='1';
  let base=null;
  if (env.APX_WEB_PUBLIC_URL) {
    base=new URL(env.APX_WEB_PUBLIC_URL);
    if (base.pathname!=='/' || base.search || base.hash || base.username || base.password ||
       (base.protocol!=='https:' && !(local && base.protocol==='http:' && localHostname(base.hostname)))) {
      throw new Error('APX_WEB_PUBLIC_URL harus berupa origin HTTPS (HTTP hanya untuk pengembangan localhost).');
    }
  }
  const allowedOrigins=(env.APX_WEB_CORS_ORIGINS || '').split(',').map(v=>v.trim()).filter(Boolean);
  const hookOrigins=(env.APX_WEBHOOK_ORIGINS || '').split(',').map(v=>v.trim()).filter(Boolean);
  for (const origin of [...allowedOrigins,...hookOrigins]) {
    let u;try { u=new URL(origin); } catch { throw new Error('Origin tidak valid.'); }
    if (u.origin!==origin || u.protocol!=='https:') throw new Error('Allowlist hanya menerima origin HTTPS.');
  }
  const proxy=(env.APX_WEB_TRUSTED_PROXIES || '').split(',').map(v=>v.trim()).filter(Boolean);
  if (proxy.some(v=>!net.isIP(v))) throw new Error('Proxy tepercaya harus ditulis sebagai IP.');
  const isTrusted=req=>proxy.includes(req.socket.remoteAddress) || proxy.includes(req.socket.remoteAddress?.replace(/^::ffff:/,''));
  const originOK=req=>base && String(req.headers.host || '').toLowerCase()===base.host.toLowerCase();
  const allowAuth=req=>Boolean(originOK(req) && (
    (base.protocol==='https:' && (req.socket.encrypted || (isTrusted(req) && req.headers['x-forwarded-proto']==='https'))) ||
    (base.protocol==='http:' && local && loopback(req.socket.remoteAddress))));
  return { port,host,base,allowedOrigins,hookOrigins,allowAuth,
    tlsPaths:{ certificate:env.APX_WEB_TLS_CERT,key:env.APX_WEB_TLS_KEY },
    panelConfigured:{application:Boolean(settings.panelUrl && settings.appApiKey),client:Boolean(settings.panelUrl && settings.clientApiKey)},
    safe:()=>({ hostBinding:host,internalPort:port,publicPort:base ? Number(base.port || (base.protocol==='https:' ? 443:80)) : null,
      publicUrl:base?.origin || null,transport:base?.protocol==='https:'?'https':base?'localhost-http':'public-readonly',
      trustedProxies:proxy.length, webhookDestinations:hookOrigins.length }),
  };
}

// Lock-free initialization using an atomic hard link. The complete secret file is linked
// only after all bytes are on disk, so a concurrent bot/worker never reads a partial key.
function webhookKeys(store,env=process.env) {
  const supplied=env.APX_DEVELOPER_KEY;
  if (supplied) return vault(supplied,env.APX_PREVIOUS_DEVELOPER_KEY);
  const dir=directory(), filename=path.join(dir,'developer.key');
  let value;
  try { value=fs.readFileSync(filename,'utf8'); } catch (err) {
    if (err.code!=='ENOENT') throw err;
    if (store.get('SELECT 1 FROM dev_hooks LIMIT 1')) throw new Error('Kunci webhook hilang. Pulihkan developer.key.');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const tmp=filename+'.'+randomBytes(16).toString('hex');
    try {
      const fd=fs.openSync(tmp,'wx',0o600);
      try { fs.writeFileSync(fd,randomBytes(32).toString('hex')); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try { fs.linkSync(tmp,filename); } catch(e) { if (e.code!=='EEXIST') throw e; }
    } finally { fs.rmSync(tmp,{force:true}); }
    value=fs.readFileSync(filename,'utf8');
  }
  return vault(value.trim(),env.APX_PREVIOUS_DEVELOPER_KEY);
}
module.exports={readConfig,webhookKeys};
