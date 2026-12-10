'use strict';

const { createServer }=require('node:http');
const https=require('node:https');
const fs=require('node:fs');
const path=require('node:path');
const { randomUUID, timingSafeEqual }=require('node:crypto');
const { performance }=require('node:perf_hooks');
const { groups,openapi,validate,canonical,id,object,text }=require('./contract');
const { actions }=require('./actions');
const { templates }=require('./templates');
const { fail,hash,DAY,MINUTE }=require('./store');

const ROOT=path.join(__dirname,'..','..','web');
const HTTP_BODY_LIMIT=16*1024;
const mutates=method=>!['GET','HEAD','OPTIONS'].includes(method);
const isHttpErr=err=>Number.isInteger(err?.status) && typeof err.code==='string' && err.status>=400 && err.status<600;
const compiled=groups.map(route=>({
  ...route,segments:route.path.split('/'),
}));
function match(pathname,method) {
  const segments=pathname.split('/');
  for (const route of compiled) {
    if (route.method!==method || segments.length!==route.segments.length) continue;
    const params={}; let matched=true;
    for (let i=0;i<segments.length;i++) {
      const part=route.segments[i];
      if (part.startsWith('{')) params[part.slice(1,-1)]=segments[i];
      else if (part!==segments[i]) { matched=false;break; }
    }
    if (matched) {
      for (const value of Object.values(params)) validate(id,decodeURIComponent(value),'ID');
      return {route,params:Object.fromEntries(Object.entries(params).map(([key,value])=>[key,decodeURIComponent(value)]))};
    }
  }
  return null;
}
function queryInput(url,route) {
  const found={};
  for (const [key,raw] of url.searchParams) {
    if (!Object.hasOwn(route.query || {},key) || Object.hasOwn(found,key)) throw fail(400,'VALIDATION','Parameter query tidak didukung atau berulang.');
    const schema=route.query[key];
    const value=schema.type==='integer' && /^\d+$/.test(raw) ? Number(raw):raw;
    found[key]=validate(schema,value,key);
  }
  if (route.requiredQuery?.some(k=>!Object.hasOwn(found,k))) throw fail(400,'VALIDATION','Parameter query belum lengkap.');
  return {...found,limit:found.limit || 20,offset:found.offset || 0};
}
const literalEqual=(a,b)=>{
  const x=Buffer.from(String(a || '')),y=Buffer.from(String(b || ''));
  return x.length===y.length && timingSafeEqual(x,y);
};
function json(res,status,body) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
}
function content(res,type,bytes,cache='no-store') {
  res.writeHead(200,{'Content-Type':type,'Cache-Control':cache});
  res.end(bytes);
}
function bodyInput(req, schema) {
  if (!schema) {
    if (Number(req.headers['content-length']) || req.headers['transfer-encoding']) throw fail(400,'VALIDATION','Route ini tidak menerima body.');
    return {};
  }
  if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()!=='application/json') {
    throw fail(415,'CONTENT_TYPE','Gunakan application/json.');
  }
  if (Number(req.headers['content-length'])>HTTP_BODY_LIMIT) throw fail(413,'BODY_TOO_LARGE','Body melebihi 16 KiB.');
  return new Promise((resolve,reject)=>{
    const chunks=[];let length=0;
    req.on('data',chunk=>{
      length+=chunk.length;
      if (length>HTTP_BODY_LIMIT) {
        reject(fail(413,'BODY_TOO_LARGE','Body melebihi 16 KiB.'));
        chunks.length=0;
      } else chunks.push(chunk);
    });
    req.once('end',()=>{
      if (length>HTTP_BODY_LIMIT) return;
      try { resolve(validate(schema,JSON.parse(Buffer.concat(chunks).toString('utf8')),'Body')); }
      catch { reject(fail(400,'VALIDATION','Body JSON tidak sesuai kontrak.')); }
    });
    req.once('aborted',()=>reject(fail(400,'INVALID_REQUEST','Permintaan terputus.')));
    req.once('error',reject);
  });
}
function authToken(req) {
  const authorization=req.headers.authorization;
  if (authorization!=null) return { value:/^Bearer (apx_key_[A-Za-z0-9_-]{43})$/.exec(authorization)?.[1] || '', bearer:true };
  const cookie=String(req.headers.cookie || '').split(';').map(s=>s.trim()).filter(s=>s.startsWith('apx_session='));
  return {value:cookie.length===1 ? cookie[0].slice('apx_session='.length) : '', bearer:false};
}
function sessionCookie(config,value,maxAge) {
  return 'apx_session='+value+'; Max-Age='+maxAge+'; Path=/; HttpOnly; SameSite=Strict'+(config.base?.protocol==='https:'?'; Secure':'');
}
const roleFor=async(db,uid)=>(await db.isOwner(uid))?'owner':(await db.isAdmin(uid))?'admin':'user';
function allowOrigin(req,config) {
  return config.base && req.headers.origin===config.base.origin;
}
function csrf(req,config,identity) {
  if (mutates(req.method) && identity.kind==='session' &&
      (!allowOrigin(req,config) || !literalEqual(req.headers['x-csrf-token'],identity.csrf))) {
    throw fail(403,'CSRF','Origin atau token CSRF tidak cocok.');
  }
}
function routeAccess(scope,actor) {
  if (scope==='public') return;
  if (!actor) throw fail(401,'AUTH_REQUIRED','Masuk melalui Telegram atau gunakan API key.');
  if (['session','owner','admin'].includes(scope)) {
    if (actor.kind!=='session' || (scope==='owner' && actor.role!=='owner') ||
        (scope==='admin' && !['admin','owner'].includes(actor.role))) throw fail(403,'FORBIDDEN','Peran dan sesi tidak memenuhi izin.');
  } else if (actor.kind==='key' && !actor.scopes.includes(scope)) throw fail(403,'SCOPE_REQUIRED','Scope API key tidak memenuhi izin.');
}
function publicAssets(res,pathname) {
  const asset=({ '/':'index.html','/portal':'index.html','/docs':'index.html','/admin':'index.html',
    '/status':'index.html','/builder':'index.html','/marketplace':'index.html','/usage':'index.html',
    '/customer':'index.html','/support':'index.html','/webhooks':'index.html','/assets/app.css':'app.css','/assets/app.js':'app.js',
  })[pathname];
  if (!asset) return false;
  const type=asset.endsWith('.css')?'text/css':asset.endsWith('.js')?'application/javascript':'text/html';
  content(res,type+'; charset=utf-8',fs.readFileSync(path.join(ROOT,asset)));
  return true;
}
function safeError(err) {
  if (isHttpErr(err)) return err;
  if (err instanceof URIError || err instanceof TypeError && /^[A-Za-z][A-Za-z0-9 .+_-]{0,100} (?:bertipe|tidak|di luar|memiliki|mempunyai|belum|berisi)/.test(err.message)) {
    return fail(400,'VALIDATION','Parameter tidak sesuai kontrak.');
  }
  if (err?.status===401 || err?.status===403 || err?.name==='ProviderError') return fail(503,'UPSTREAM_UNAVAILABLE','Provider belum dapat menyelesaikan permintaan.');
  if (err?.code?.startsWith?.('ERR_SQLITE')) return fail(503,'STORAGE_UNAVAILABLE','Penyimpanan belum dapat menyelesaikan permintaan.');
  if (typeof err?.message==='string' && /^(VPS |Akun |Stok |Tiket |Pesanan )/.test(err.message)) {
    return fail(409,'STATE_CONFLICT','Kondisi resource tidak mengizinkan tindakan ini.');
  }
  return fail(503,'BACKEND_UNAVAILABLE','Backend belum dapat menyelesaikan permintaan ini.');
}

function createHttp(deps) {
  const {store,db,config}=deps;
  const impl=actions(deps);
  for (const route of groups) if (route.available && typeof impl[route.operation]!=='function') throw new Error('Missing API implementation: '+route.operation);
  async function handler(req,res) {
    const requestId=randomUUID(),start=performance.now();
    let actor=null, route=null, resultStatus=500;
    const finish=(status,data)=>{ resultStatus=status;json(res,status,{data,requestId}); };
    const limited=buckets=>{
      const remaining=store.limit(buckets);
      if (remaining) {
        res.setHeader('Retry-After',remaining);
        throw fail(429,'RATE_LIMIT','Batas permintaan tercapai.');
      }
    };
    const peer=req.socket.remoteAddress || 'unknown';
    const commonHeaders={
      'X-Request-ID':requestId,'X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin',
      'X-Frame-Options':'DENY','Permissions-Policy':'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    };
    for (const [k,v] of Object.entries(commonHeaders)) res.setHeader(k,v);
    if (config.base?.protocol==='https:' && config.allowAuth(req)) res.setHeader('Strict-Transport-Security','max-age=31536000');
    const cors=Boolean(req.headers.origin && config.allowedOrigins.includes(req.headers.origin));
    if (cors) {
      res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
      res.setHeader('Access-Control-Expose-Headers','X-Request-ID, Retry-After');
      res.setHeader('Vary','Origin');
    }
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.length>4096) throw fail(400,'INVALID_REQUEST','URL tidak valid.');
      const parsed=new URL(req.url,'http://localhost');
      const pathname=parsed.pathname;
      if (req.method==='OPTIONS') {
        if (!cors || !pathname.startsWith('/api/v1/')) throw fail(403,'CORS_DENIED','Origin tidak diizinkan.');
        res.writeHead(204,{'Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE',
          'Access-Control-Allow-Headers':'Authorization, Content-Type, Idempotency-Key','Access-Control-Max-Age':'600'});
        return res.end();
      }
      if (req.method==='GET' && pathname==='/healthz') {
        store.get('SELECT 1 AS healthy');
        return finish(200,{status:'ready'});
      }
      if (req.method==='GET' && ['/openapi.json','/openapi.yaml'].includes(pathname)) {
        limited([['public:'+peer,MINUTE,60]]);
        res.setHeader('Content-Disposition','attachment; filename="apxid-'+pathname.slice(1)+'"');
        // JSON is a valid YAML 1.2 document, but use a true block YAML serializer for download.
        return content(res,pathname.endsWith('.yaml')?'application/yaml':'application/json',
          pathname.endsWith('.yaml')?yaml(openapi()):JSON.stringify(openapi(),null,2));
      }
      if (req.method==='GET' && pathname.startsWith('/templates/')) {
        const slug=pathname.slice('/templates/'.length);
        if (!/^[a-z0-9-]+\.zip$/.test(slug)) throw fail(404,'NOT_FOUND','Template tidak ditemukan.');
        const data=templates.get(slug.slice(0,-4));
        if (!data) throw fail(404,'NOT_FOUND','Template tidak ditemukan.');
        limited([['public:'+peer,MINUTE,60]]);
        res.setHeader('Content-Disposition','attachment; filename="'+slug+'"');
        return content(res,'application/zip',data.archive());
      }
      if (req.method==='GET' && publicAssets(res,pathname)) return;
      if (pathname==='/auth/exchange' && req.method==='POST') {
        if (!config.allowAuth(req) || !allowOrigin(req,config)) throw fail(403,'SECURE_ORIGIN_REQUIRED','Akses login dari origin HTTPS yang dikonfigurasi.');
        limited([['login:'+peer,MINUTE,15]]);
        const {code}=await bodyInput(req,object({code:text(72,20)},['code']));
        const found=store.exchange(code);
        if (!await db.getUser(found.owner) || await db.isBlacklisted(found.owner,{cleanup:false})) {
          store.revokeSession(found.owner,found.id);
          throw fail(403,'FORBIDDEN','Akun Telegram belum memenuhi izin.');
        }
        res.setHeader('Set-Cookie',sessionCookie(config,found.token,8*60*60));
        return finish(200,{csrf:found.csrf});
      }
      const authPath=['/auth/session','/auth/logout'].includes(pathname);
      const matched=authPath ? null : match(pathname,req.method);
      if (!authPath && !matched) throw fail(404,'NOT_FOUND','Endpoint tidak ditemukan.');
      route=matched?.route;
      if (route && !route.available) throw fail(501,'PLANNED','Operasi tercantum sebagai planned pada kontrak API.');
      const query=route ? queryInput(parsed,route):{};
      const token=authToken(req);
      const authNeeded=!route || route.scope!=='public';
      if (authNeeded) {
        if (!config.allowAuth(req)) throw fail(403,'SECURE_ORIGIN_REQUIRED','Gunakan origin HTTPS yang dikonfigurasi.');
        actor=store.identity(token.value);
        if (!actor || (token.bearer && actor.kind!=='key') || (!token.bearer && actor.kind!=='session')) {
          limited([['auth:'+peer,MINUTE,60]]);
          throw fail(401,'AUTH_REQUIRED','API key atau sesi tidak berlaku.');
        }
        if (!await db.getUser(actor.owner) || await db.isBlacklisted(actor.owner,{cleanup:false})) throw fail(403,'FORBIDDEN','Akun Telegram tidak aktif.');
        actor.role=await roleFor(db,actor.owner);
        const limit=store.policy();
        limited([['user:'+actor.owner,MINUTE,limit.userPerMinute],
          ...(actor.project ? [['key:'+actor.id,MINUTE,limit.keyPerMinute],['project:'+actor.project,DAY,limit.projectPerDay]] : [])]);
        if (cors && actor.kind==='session') throw fail(403,'CORS_DENIED','Sesi web tidak dapat dipakai lintas origin.');
        csrf(req,config,actor);
      } else limited([['public:'+peer,MINUTE,60]]);
      if (authPath) {
        routeAccess('session',actor);
        if (pathname==='/auth/session' && req.method==='GET') {
          return finish(200,{telegramId:actor.owner,role:actor.role,csrf:actor.csrf,expires:actor.expires});
        }
        if (pathname==='/auth/logout' && req.method==='POST') {
          store.revokeSession(actor.owner,actor.id);
          res.setHeader('Set-Cookie',sessionCookie(config,'',0));
          return finish(200,{signedOut:true});
        }
        throw fail(404,'NOT_FOUND','Endpoint tidak ditemukan.');
      }
      routeAccess(route.scope,actor);
      if (actor?.kind==='key' && actor.environment!=='production' && route.idempotent && mutates(route.method)) {
        throw fail(403,'PRODUCTION_KEY_REQUIRED','Operasi berisiko memerlukan API key project Production.');
      }
      const body=await bodyInput(req,route.body);
      let intent;
      if (route.idempotent) {
        intent=req.headers['idempotency-key'];
        if (!/^[A-Za-z0-9._:-]{8,100}$/.test(intent || '')) throw fail(400,'IDEMPOTENCY_REQUIRED','Kirim Idempotency-Key unik pada operasi ini.');
        const fingerprint=hash(JSON.stringify(canonical({ method:route.method,operation:route.operation,
          project:actor.project || null,params:matched.params,query,body })));
        const previous=store.beginIntent(actor.owner,intent,fingerprint);
        if (previous) {
          const cached=JSON.parse(previous.response);
          if (cached.replayError) throw fail(previous.status,cached.replayError.code,cached.replayError.message);
          return finish(previous.status,cached);
        }
      }
      let data;
      try { data=await impl[route.operation]({actor,params:matched.params,query,body}); }
      catch (err) {
        // Known precondition failures are replayable; unknown upstream results remain locked.
        if (intent && isHttpErr(err) && [400,403,404,409].includes(err.status)) {
          store.finishIntent(actor.owner,intent,err.status,{ replayError:{code:err.code,message:err.message} });
        }
        throw err;
      }
      if (data===undefined) throw fail(503,'BACKEND_UNAVAILABLE','Backend tidak mengembalikan hasil.');
      const status=route.status || 200;
      if (intent) store.finishIntent(actor.owner,intent,status,data);
      if (mutates(route.method) && actor) store.audit(actor.owner,'api.'+route.operation,matched.params.id || requestId);
      return finish(status,data);
    } catch (err) {
      const safe=safeError(err);
      resultStatus=safe.status;
      if (!res.headersSent) json(res,safe.status,{error:{code:safe.code,message:safe.message,requestId}});
      else if (!res.writableEnded) res.destroy();
    } finally {
      if (actor && route) {
        try { store.record({id:requestId,owner:actor.owner,project:actor.project,keyId:actor.kind==='key'?actor.id:null,
          method:req.method,operation:route.operation,status:resultStatus,elapsed:Math.round(performance.now()-start)}); } catch { /* do not print request data */ }
      }
    }
  }
  const opts={maxHeaderSize:8192,headersTimeout:12_000,requestTimeout:30_000};
  if (config.tlsPaths.certificate || config.tlsPaths.key) {
    if (!config.tlsPaths.certificate || !config.tlsPaths.key) throw new Error('Sertifikat dan kunci TLS harus diatur bersama.');
    return https.createServer({...opts,cert:fs.readFileSync(config.tlsPaths.certificate),key:fs.readFileSync(config.tlsPaths.key)},handler);
  }
  return createServer(opts,handler);
}
function yaml(value,indent=0) {
  const space=' '.repeat(indent);
  if (Array.isArray(value)) return value.length ? value.map(v=>v && typeof v==='object' && Object.keys(v).length ?
    space+'-\n'+yaml(v,indent+2) : space+'- '+JSON.stringify(v)).join('\n') : space+'[]';
  return Object.entries(value).filter(([,v])=>v!==undefined).map(([key,v])=>space+JSON.stringify(key)+':'+
    (v && typeof v==='object' && Object.keys(v).length ? '\n'+yaml(v,indent+2) : ' '+JSON.stringify(v))).join('\n');
}
module.exports={createHttp, yaml};
