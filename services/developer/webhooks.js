'use strict';

const { randomUUID, randomBytes, createHmac }=require('node:crypto');
const https=require('node:https');
const { Resolver }=require('node:dns/promises');
const { publicIPv4 }=require('../cloud/rdp');
const { fail, MINUTE }=require('./store');

const TYPES=Object.freeze(['vps.created','vps.deleted','vps.rebooted','payment.success','payment.failed',
  'wallet.updated','dns.record.created','dns.record.deleted','ticket.created','ticket.updated']);
const safeUrl=(value,origins)=>{
  let url;
  try { url=new URL(value); } catch { throw fail(400,'WEBHOOK_URL','URL webhook tidak valid.'); }
  if (url.protocol!=='https:' || url.username || url.password || url.hash || url.search || url.port ||
      !/^[a-z0-9.-]+\.[a-z0-9]+$/i.test(url.hostname) || !origins.has(url.origin)) {
    throw fail(400,'WEBHOOK_ORIGIN','Origin HTTPS belum diizinkan operator.');
  }
  return url;
};
const signing=(key,ts,body)=>'t='+ts+',v1='+createHmac('sha256',key).update(ts+'.'+body).digest('hex');

function sendPinned(url,ip,headers,body) {
  return new Promise((resolve,reject)=>{
    const request=https.request(url,{
      method:'POST', headers, timeout:5000, agent:false, family:4,
      lookup:(host,opts,cb)=>{
        if (host!==url.hostname || !publicIPv4(ip)) return cb(new Error('Webhook destination denied'));
        return opts.all ? cb(null,[{address:ip,family:4}]) : cb(null,ip,4);
      },
    },response=>{
      response.destroy(); // Status only; never read remote text or follow redirects.
      resolve(response.statusCode);
    });
    const deadline=setTimeout(()=>request.destroy(new Error('Timeout')),6000);
    request.once('close',()=>clearTimeout(deadline));
    request.on('timeout',()=>request.destroy(new Error('Timeout')));
    request.on('error',reject);
    request.end(body);
  });
}

function createHooks({store, vault, origins=[], lookup=host=>new Resolver({timeout:2500,tries:1}).resolve4(host), send=sendPinned}) {
  const allowed=new Set(origins);
  const requiredVault=()=>{
    if (!vault) throw fail(503,'WEBHOOK_UNAVAILABLE','Penyimpanan webhook belum aktif.');
    return vault;
  };
  function safeEvents(events) {
    if (!events.every(e=>TYPES.includes(e))) throw fail(400,'WEBHOOK_EVENT','Jenis event belum didukung.');
    return JSON.stringify(events);
  }
  function get(owner,id) {
    const row=store.get('SELECT * FROM dev_hooks WHERE owner=? AND id=?',owner,id);
    if (!row) throw fail(404,'NOT_FOUND','Webhook tidak ditemukan.');
    return row;
  }
  const view=({envelope,events,...row})=>({...row,events:JSON.parse(events),enabled:Boolean(row.enabled)});
  function create(owner,body) {
    const project=store.project(owner,body.projectId);
    if (project.status!=='active') throw fail(409,'PROJECT_SUSPENDED','Project tidak aktif.');
    const url=safeUrl(body.url,allowed), events=safeEvents(body.events), key='apx_hook_'+randomBytes(32).toString('base64url');
    return store.tx(()=>{
      if (store.get('SELECT COUNT(*) AS n FROM dev_hooks WHERE project=? AND enabled=1',project.id).n>=5) {
        throw fail(409,'WEBHOOK_LIMIT','Batas webhook aktif tercapai.');
      }
      const id=randomUUID();
      store.run('INSERT INTO dev_hooks VALUES (?,?,?,?,?,?,1,?)',id,owner,project.id,url.href,events,
        requiredVault().seal(key,'developer-webhook:'+id),store.now());
      store.audit(owner,'webhook.created',id);
      return {...view(get(owner,id)),secret:key};
    });
  }
  function patch(owner,id,body) {
    return store.tx(()=>{
      const current=get(owner,id);
      const url=body.url ? safeUrl(body.url,allowed).href : current.url;
      const events=body.events ? safeEvents(body.events) : current.events;
      const enabled=body.enabled ?? Boolean(current.enabled);
      if (enabled && !current.enabled && store.get('SELECT COUNT(*) AS n FROM dev_hooks WHERE project=? AND enabled=1',current.project).n>=5) {
        throw fail(409,'WEBHOOK_LIMIT','Batas webhook aktif tercapai.');
      }
      if (url!==current.url || !enabled) store.run("UPDATE dev_deliveries SET status='cancelled',updated=? WHERE hook=? AND status='queued'",store.now(),id);
      store.run('UPDATE dev_hooks SET url=?,events=?,enabled=? WHERE id=?',url,events,Number(enabled),id);
      store.audit(owner,'webhook.updated',id);
      return view(get(owner,id));
    });
  }
  function emit(owner,type,resource,id=randomUUID(), at=store.now(), only=null) {
    if (!TYPES.includes(type) && !(type==='webhook.test' && only)) throw new Error('Unsupported webhook event');
    return store.tx(()=>{
      const hooks=store.all(`SELECT h.id,h.events FROM dev_hooks h JOIN dev_projects p ON p.id=h.project
        WHERE h.owner=? AND h.enabled=1 AND h.created<=? AND p.status='active'`,owner,at)
        .filter(h=>only ? h.id===only : JSON.parse(h.events).includes(type));
      if (!hooks.length) return null;
      if (!store.run('INSERT OR IGNORE INTO dev_events VALUES (?,?,?,?,?)',id,owner,type,resource,at)) return id;
      for (const hook of hooks) store.run("INSERT INTO dev_deliveries VALUES (?,?,0,?,NULL,NULL,'queued',NULL,?)",
        id,hook.id,at,store.now());
      return id;
    });
  }
  function observeOrders(cloud) {
    if (!cloud) return;
    for (const {owner,start} of store.all('SELECT owner,MIN(created) AS start FROM dev_hooks WHERE enabled=1 GROUP BY owner')) {
      for (const event of cloud.platformEvents?.(owner,Math.max(start,store.now()-7*24*60*60_000)) || []) {
        const type = ({'instance.reboot':'vps.rebooted','dns.POST':'dns.record.created','dns.DELETE':'dns.record.deleted',
          'support.created':'ticket.created','support.message':'ticket.updated','support.closed':'ticket.updated',
          'support.reopened':'ticket.updated'})[event.action];
        if (event.action==='instance.reboot' && event.outcome!=='ok') continue;
        const dns=event.action.startsWith('dns.');
        if (dns && !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9-]{27}|[0-9]{1,16})$/i.test(event.outcome)) continue;
        if(type)emit(owner,type,dns?event.outcome:event.subject,'audit:'+event.id,event.at);
      }
      for (const o of cloud.commerce.orders(owner)) {
        if (!o.config.staffProvision && o.paid_at != null) emit(owner,'payment.success',o.id,'paid:'+o.id,o.paid_at);
        if (o.config.paymentMethod==='wallet' && o.paid_at!=null) emit(owner,'wallet.updated',o.id,'wallet:'+o.id,o.paid_at);
        if (o.state==='expired' || o.state==='wallet_declined') emit(owner,'payment.failed',o.id,'failed:'+o.id,o.updated_at);
        if (['active','deleted'].includes(o.state)) {
          const creation=cloud.logs('instance.created',o.id)[0];
          if (creation) emit(owner,'vps.created',o.id,'created:'+o.id,creation.at);
        }
        if (o.state==='deleted') emit(owner,'vps.deleted',o.id,'deleted:'+o.id,o.updated_at);
      }
    }
  }
  async function drain() {
    if (!vault) return;
    const rows=store.all(`SELECT event,hook FROM dev_deliveries WHERE status='queued' AND next<=?
      AND (lease_until IS NULL OR lease_until<=?) ORDER BY next LIMIT 8`,store.now(),store.now());
    for (const d of rows) {
      const lease=randomUUID(), t=store.now();
      if (!store.run(`UPDATE dev_deliveries SET lease=?,lease_until=?,attempts=attempts+1,updated=?
        WHERE event=? AND hook=? AND status='queued' AND (lease_until IS NULL OR lease_until<=?)`,lease,t+MINUTE,t,d.event,d.hook,t)) continue;
      const row=store.get(`SELECT o.attempts,h.url,h.envelope,h.enabled,h.events,e.type,e.resource,e.at,p.status AS project_status FROM dev_deliveries o
        JOIN dev_hooks h ON h.id=o.hook JOIN dev_events e ON e.id=o.event JOIN dev_projects p ON p.id=h.project
        WHERE o.event=? AND o.hook=? AND o.lease=?`,d.event,d.hook,lease);
      let status='queued', code=null;
      try {
        if (!row.enabled || row.project_status!=='active' || (row.type!=='webhook.test' && !JSON.parse(row.events).includes(row.type))) status='cancelled';
        else {
          const url=safeUrl(row.url,allowed);
          const ips=await lookup(url.hostname);
          if (!ips.length || !ips.every(publicIPv4)) throw fail(400,'WEBHOOK_ADDRESS','Tujuan webhook tidak valid.');
          const current=store.get('SELECT enabled,url FROM dev_hooks WHERE id=?',d.hook);
          if (!current?.enabled || current.url!==row.url) status='cancelled';
          else {
            const body=JSON.stringify({ id:d.event, type:row.type, resourceId:row.resource, createdAt:new Date(row.at).toISOString() });
            const ts=Math.floor(store.now()/1000);
            code=await send(url,ips[0],{ 'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),
              'X-APXID-Event':d.event,'X-APXID-Signature':signing(vault.open(row.envelope,'developer-webhook:'+d.hook),ts,body) },body);
            if (code>=200 && code<300) status='delivered';
            else if (code>=300 && code<500 && ![408,429].includes(code)) status='failed';
          }
        }
      } catch(err) { if (err.status===400) status='failed'; }
      if (status==='queued' && row.attempts>=5) status='failed';
      store.run(`UPDATE dev_deliveries SET status=?,response_status=?,next=?,lease=NULL,lease_until=NULL,updated=?
        WHERE event=? AND hook=? AND lease=?`,status,code,store.now()+15_000*(2**Math.min(row.attempts,8)),store.now(),d.event,d.hook,lease);
    }
  }
  return { create,patch,view,get,emit,observeOrders,drain, types:TYPES };
}

module.exports={createHooks,safeUrl,signing,sendPinned,TYPES};
