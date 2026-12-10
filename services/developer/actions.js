'use strict';

const { randomUUID, randomBytes } = require('node:crypto');
const { Resolver } = require('node:dns/promises');
const { providers } = require('../cloud/providers');
const { recordInput } = require('../cloud/dns');
const { findOffer,queueCheckout,jobStatus }=require('./jobs');
const { apiIndex, plans }=require('./contract');
const { fail, DAY }=require('./store');

const unavailable=()=>fail(503,'BACKEND_UNAVAILABLE','Backend belum siap untuk operasi ini.');
const missing=(resource='Resource')=>fail(404,'NOT_FOUND',resource+' tidak ditemukan.');
const only=(obj,fields)=>Object.fromEntries(fields.filter(k=>obj && Object.hasOwn(obj,k)).map(k=>[k,obj[k]]));
const pages=(items,q)=>items.slice(q.offset,q.offset+q.limit);
const unique=(items,key)=>[...new Map(items.map(i=>[key(i),i])).values()];
const panelView=row=>only(row,['serverId','identifier','uuid','serverName','name','status','createdAt','expiresAt','nodeId','is_premium']);
const nodeView=row=>only(row,['id','name','memory','memory_overallocate','disk','disk_overallocate','maintenance_mode','location_id','allocated_resources']);
const depositView=row=>({ id:row.id, type:'deposit',state:row.status,method:'qris',amount:row.amount,total:row.total,createdAt:row.createdAt,paidAt:row.paidAt || null });
const backupView=row=>only(row,['uuid','name','bytes','is_successful','is_locked','created_at','completed_at']);
const publicProvider=(id,p)=>({id,name:p.label,commerce:id==='civo',dns:['cloudflare','civo'].includes(id)});
const accountView=row=>({id:row.id,provider:row.provider,name:row.name,enabled:Boolean(row.enabled),health:row.health,checked:row.checked_at});
const orderView=o=>({ id:o.id,state:o.state,product:o.config.product || 'vps',provider:o.config.provider,hostname:o.config.hostname,
  region:o.config.region,size:o.config.size,os:o.config.os,cpu:o.config.cpu,ram:o.config.ram,storage:o.config.storage,
  tier:o.config.tier,days:o.config.days,amount:o.amount,paidAt:o.paid_at,createdAt:o.created_at });
const txView=t=>only(t,['id','type','amount','reference','balanceAfter','createdAt']);

function actions({ store,getCloud,db,panel,config,hooks,lookupTxt=host=>new Resolver({timeout:2500,tries:1}).resolveTxt(host) }) {
  const cloud=()=>{ const svc=getCloud(); if (!svc) throw unavailable(); return svc; };
  const owner=c=>c.actor.owner;
  const getOrder=(c,id=c.params.id)=>{
    const row=cloud().commerce.order(id);
    if (!row || row.customer!==owner(c) || (row.config.staffProvision && (c.actor.role==='user' || c.actor.kind!=='session'))) throw missing('Pesanan');
    return row;
  };
  const orders=c=>cloud().commerce.orders(owner(c)).filter(o=>!o.config.staffProvision || (c.actor.role!=='user' && c.actor.kind==='session'));
  const instanceOrders=c=>orders(c).filter(o=>['active','deleting','delete_review','deleted'].includes(o.state));
  const attention=new Set(['stock_review','uncertain','payment_review','invoice_unknown','delete_review']);
  const account=(id)=>{
    const a=cloud().accounts.get(0,id);
    if (!a) throw missing('Akun provider');
    return a;
  };
  const provider=id=>{ if (!Object.hasOwn(providers,id)) throw missing('Provider'); return publicProvider(id,providers[id]); };
  const requireCivo=id=>{
    provider(id);
    if (id!=='civo') throw fail(409,'CAPABILITY_UNAVAILABLE','Adapter belum menerbitkan katalog atau kuota compute.');
  };
  function currentStatus() {
    const heartbeat=store.get("SELECT heartbeat FROM dev_service WHERE name='bot'")?.heartbeat;
    return { web:'ok', database:'ok',bot:heartbeat && heartbeat>=store.now()-90_000?'ok':'unknown',version:'1.0.0' };
  }
  const ensurePanel=(kind='application')=>{
    if (!config.panelConfigured?.[kind]) throw unavailable();
    return panel;
  };
  async function ownPanel(c,id,admin=false) {
    const candidates=admin ? await db.getAllServers() : await db.getUserServers(owner(c));
    const s=candidates.find(row=>String(row.serverId)===id || row.identifier===id);
    if (!s) throw missing('Server panel');
    return s;
  }
  function panelId(row) {
    if (!row.identifier || !/^[a-z0-9-]{3,64}$/i.test(row.identifier)) throw unavailable();
    return row.identifier;
  }
  const grant=(c,id=c.params.id)=>{
    const item=store.get('SELECT * FROM dev_dns_grants WHERE id=? AND owner=?',id,owner(c));
    if (!item) throw missing('Zona');
    return item;
  };
  const recordView=(g,row)=>({...only(row,['name','type','content','proxied','ttl','priority']),id:g.id+'~'+row.id,domainId:g.id});
  async function lookupRecord(c) {
    const [domainId,recordId,...rest]=c.params.id.split('~');
    if (!domainId || !recordId || rest.length) throw fail(400,'VALIDATION','Gunakan ID record dari daftar zona.');
    const g=grant(c,domainId);
    const records=await cloud().dns.records(0,g.account,g.zone);
    const row=records.find(r=>r.id===recordId);
    if (!row) throw missing('Record DNS');
    return {g,row};
  }
  const userPayment=(row,p)=>({ id:row.id,type:row.config.product || 'vps', state:row.state,method:row.config.paymentMethod || 'qris',
    amount:row.amount,total:p?.payable ?? null, expiresAt:p?.expires_at || null,createdAt:row.created_at,paidAt:row.paid_at || null });
  const invoice=(c,row)=>userPayment(row,cloud().commerce.payment(row.id));
  const auditLog=(r)=>only(r,['id','actor','action','subject','outcome','at']);
  const cloudLogs=id=>cloud().logs('',id).map(auditLog);
  const usage=c=>{
    if (c.query.project) store.project(owner(c),c.query.project);
    const projectId=c.actor.project || c.query.project;
    if (c.actor.project && c.query.project && c.actor.project!==c.query.project) throw missing('Project');
    return {...store.usage(owner(c),store.now()-(c.query.days || 7)*DAY,projectId),limits:store.policy()};
  };
  function upstreamInput(g,zone,record) {
    try { recordInput('cloudflare',zone.name,record); } catch { throw fail(400,'VALIDATION','Nama, TTL, proxy, atau target DNS tidak valid.'); }
    return record;
  }
  async function offers(c) {
    requireCivo(c.params.id);
    const days=c.query.duration || 30;
    if (![30,60,90].includes(days)) throw fail(400,'VALIDATION','Durasi harus 30, 60, atau 90 hari.');
    const data=await cloud().commerce.catalog(c.query.tier || 'SUBSLOW',days,true,c.query.product || 'vps');
    return data.items.filter(v=>!c.query.region || c.query.region===v.region).map(v=>only(v,
      ['provider','region','size','cpu','ram','storage','image','os','tier','days','amount','state','product']));
  }
  const providerRows=c=>{provider(c.params.id);return cloud().accounts.all(0).filter(a=>a.provider===c.params.id);};
  async function vpsDetails(c,id=c.params.id) {
    const row=getOrder(c,id);
    if (row.state!=='active') throw fail(409,'VPS_UNAVAILABLE','VPS tidak berstatus aktif dalam sistem.');
    const value=await cloud().commerce.instanceAction(owner(c),id,'details');
    return {...orderView(row),instance:only(value,['id','hostname','status','publicIp','privateIp','tags'])};
  }
  const vpsAction=action=>async c=>{
    getOrder(c);
    await cloud().commerce.instanceAction(owner(c),c.params.id,action);
    return {id:c.params.id,action, accepted:true};
  };
  async function panelAction(c,method) {
    const s=await ownPanel(c,c.params.id,true);
    if (!/^[0-9]+$/.test(String(s.serverId))) throw unavailable();
    await ensurePanel()[method](s.serverId);
    store.audit(owner(c),method,String(s.serverId));
    return {id:String(s.serverId), accepted:true};
  }
  const healthData=()=>({...currentStatus(), worker:store.get("SELECT heartbeat FROM dev_service WHERE name='worker'")?.heartbeat ?? null});
  const jobList=c=>store.all(`SELECT id,state,issue,created,updated FROM dev_jobs WHERE owner=? AND (? IS NULL OR project=?)
    ORDER BY created DESC LIMIT ? OFFSET ?`,owner(c),c.actor.project || null,c.actor.project || null,c.query.limit,c.query.offset);
  async function legacyUserId(value) {
    if(!/^[1-9][0-9]{0,15}$/.test(value)) throw fail(400,'VALIDATION','Telegram ID tidak valid.');
    const uid=Number(value), u=Number.isSafeInteger(uid) && await db.getUser(uid);
    if(!u)throw missing('Pengguna');
    return {uid,u};
  }
  return {
    async profile(c) {
      const u=await db.getUser(owner(c));
      return {telegramId:owner(c),username:u?.username || '',role:c.actor.role,profile:store.get('SELECT name,bio,created FROM dev_profiles WHERE owner=?',owner(c)) ||
        {name:[u?.firstName,u?.lastName].filter(Boolean).join(' '),bio:''}};
    },
    async profilePatch(c) {
      const u=await db.getUser(owner(c));
      return store.tx(()=>{
        const profile=store.get('SELECT name,bio,created FROM dev_profiles WHERE owner=?',owner(c)) ||
          {name:[u?.firstName,u?.lastName].filter(Boolean).join(' '),bio:'',created:store.now()};
        const next={...profile,...c.body};
        store.run(`INSERT INTO dev_profiles VALUES (?,?,?,?) ON CONFLICT(owner) DO UPDATE SET name=excluded.name,bio=excluded.bio`,
          owner(c),next.name,next.bio,next.created);
        store.audit(owner(c),'profile.updated','developer');
        return next;
      });
    },
    activity:c=>store.activity(owner(c),c.query.limit,c.query.offset),
    sessions:c=>store.all('SELECT id,created,expires,revoked FROM dev_sessions WHERE owner=? ORDER BY created DESC LIMIT ? OFFSET ?',
      owner(c),c.query.limit,c.query.offset).map(s=>({...s,current:s.id===c.actor.id})),
    sessionRemove:c=>{ if (!store.revokeSession(owner(c),c.params.id)) throw missing('Sesi');return {revoked:true}; },
    preferences:c=>cloud().care.preferences(owner(c)),
    preferencePatch:c=>cloud().care.setPreferences(owner(c),c.body),
    security:c=>({role:c.actor.role,loginMethod:'Telegram',
      activeKeys:store.get('SELECT COUNT(*) AS n FROM dev_keys WHERE owner=? AND revoked IS NULL AND expires>?',owner(c),store.now()).n,
      activeSessions:store.get('SELECT COUNT(*) AS n FROM dev_sessions WHERE owner=? AND revoked IS NULL AND expires>?',owner(c),store.now()).n}),
    usage,
    servers:c=>pages(instanceOrders(c).filter(o=>!c.query.state || o.state===c.query.state).map(orderView),c.query),
    async vpsCreate(c) { await findOffer(cloud(),c.body); return queueCheckout(store,c.actor,c.body); },
    vpsDetails,
    vpsDelete:vpsAction('delete'),vpsReboot:vpsAction('reboot'),vpsShutdown:vpsAction('stop'),vpsPower:vpsAction('start'),
    vpsHistory:c=>{getOrder(c);return pages(cloudLogs(c.params.id),c.query);},
    providers:()=>Object.entries(providers).map(([id,p])=>publicProvider(id,p)),
    provider:c=>provider(c.params.id),
    regions:async c=>pages(unique((await offers(c)).map(v=>({region:v.region})),v=>v.region),c.query),
    plans:async c=>pages(unique((await offers(c)).map(v=>only(v,['region','size','cpu','ram','storage'])),v=>v.region+'|'+v.size),c.query),
    images:async c=>pages(unique((await offers(c)).map(v=>only(v,['region','image','os'])),v=>v.region+'|'+v.image),c.query),
    availability:async c=>pages((await offers(c)).map(v=>only(v,['region','size','image','state'])),c.query),
    async quotas(c) {
      requireCivo(c.params.id);
      const selected=pages(providerRows(c),c.query);
      return Promise.all(selected.map(async a=>({account:a.id,regions:(await cloud().accounts.inventory(a.id))
        .map(v=>only(v,['region','state','quota','reason']))})));
    },
    providerInstances:c=>{provider(c.params.id);return pages(instanceOrders(c).filter(o=>o.config.provider===c.params.id).map(orderView),c.query);},
    providerHealth:c=>pages(providerRows(c).map(accountView),c.query),
    pricing:async c=>pages(await offers(c),c.query),
    panels:()=>({ configured:Boolean(config.panelConfigured?.application || config.panelConfigured?.client), resources:Boolean(config.panelConfigured?.client) }),
    panelServers:async c=>pages((await db.getUserServers(owner(c))).map(panelView),c.query),
    async panelServer(c) {
      const s=await ownPanel(c,c.params.id);
      const live=await ensurePanel().getServerById(s.serverId);
      return {...panelView(s),live:only(live,['id','name','identifier','status','suspended','limits','feature_limits','created_at'])};
    },
    panelSuspend:c=>panelAction(c,'suspendServer'),panelUnsuspend:c=>panelAction(c,'unsuspendServer'),
    panelNodes:async c=>pages((await ensurePanel().listNodes()).map(nodeView),c.query),
    async panelNode(c) {
      if (!/^[1-9][0-9]{0,10}$/.test(c.params.id)) throw fail(400,'VALIDATION','ID node tidak valid.');
      return nodeView(await ensurePanel().getNodeById(c.params.id));
    },
    async panelResources(c) {
      const s=await ownPanel(c,c.params.id);
      const resource=await ensurePanel('client').getServerStatus(panelId(s));
      return {...only(resource,['current_state','is_suspended']),
        resources:only(resource?.resources,['memory_bytes','cpu_absolute','disk_bytes','network_rx_bytes','network_tx_bytes','uptime'])};
    },
    wallet:async c=>({balance:await db.getBalance(owner(c)),currency:'IDR'}),
    walletHistory:async c=>pages((await db.getWalletHistory(owner(c),c.query.limit+c.query.offset)).map(txView),c.query),
    async payments(c) {
      const batch=[...(getCloud()?.commerce.orders(owner(c)) || []).filter(o=>!o.config.staffProvision).map(o=>invoice(c,o)),
        ...(await db.getUserDeposits(owner(c),100)).map(depositView)];
      return pages(batch.sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)),c.query);
    },
    async payment(c) {
      if (c.params.id.startsWith('DP')) {
        const d=await db.getDeposit(c.params.id);
        if (!d || d.telegramId!==owner(c)) throw missing('Pembayaran');
        return depositView(d);
      }
      return invoice(c,getOrder(c));
    },
    async paymentVerify(c) { const row=getOrder(c); return invoice(c,(await cloud().commerce.sync(row.id,owner(c))).order); },
    invoices:c=>pages(orders(c).filter(o=>!o.config.staffProvision).map(o=>invoice(c,o)),c.query),
    invoice:c=>invoice(c,getOrder(c)),
    domains:c=>store.all('SELECT id,zone,created FROM dev_dns_grants WHERE owner=? ORDER BY created DESC LIMIT ? OFFSET ?',
      owner(c),c.query.limit,c.query.offset),
    async domain(c) {
      const g=grant(c);
      const zone=await cloud().dns.zone(0,g.account,g.zone);
      return {id:g.id,name:zone.name,zone:zone.id};
    },
    async dnsRecords(c) {
      const g=grant(c);
      return pages((await cloud().dns.records(0,g.account,g.zone)).map(r=>recordView(g,r)),c.query);
    },
    async dnsNew(c) {
      const g=grant(c); const zone=await cloud().dns.zone(0,g.account,g.zone);
      const input=upstreamInput(g,zone,c.body);
      grant(c);
      const row=await cloud().dns.write(0,owner(c),g.account,g.zone,'POST',null,input);
      return recordView(g,row);
    },
    async dnsRecord(c) { const {g,row}=await lookupRecord(c);return recordView(g,row); },
    async dnsPatch(c) {
      const {g,row}=await lookupRecord(c); const zone=await cloud().dns.zone(0,g.account,g.zone);
      const base=only(row,['name','type','content','ttl','proxied','priority']);
      if (base.name===zone.name) base.name='@';
      const input=upstreamInput(g,zone,{...base,...c.body});
      grant(c,g.id);
      return recordView(g,await cloud().dns.write(0,owner(c),g.account,g.zone,'PUT',row.id,input));
    },
    async dnsDelete(c) {
      const {g,row}=await lookupRecord(c);
      grant(c,g.id);
      await cloud().dns.write(0,owner(c),g.account,g.zone,'DELETE',row.id);
      return {id:c.params.id,deleted:true};
    },
    async subdomainCheck(c) {
      const g=grant(c,c.body.domainId);
      const zone=await cloud().dns.zone(0,g.account,g.zone);
      const name=c.body.label.toLowerCase()+'.'+zone.name;
      const rows=await cloud().dns.records(0,g.account,g.zone);
      return {name,exists:rows.some(r=>r.name.toLowerCase()===name.toLowerCase())};
    },
    projectList:c=>store.all(`SELECT * FROM dev_projects WHERE owner=? AND status<>'deleted'
      AND (? IS NULL OR id=?) ORDER BY updated DESC LIMIT ? OFFSET ?`,owner(c),c.actor.project || null,c.actor.project || null,c.query.limit,c.query.offset),
    project:c=>{
      if (c.actor.project && c.actor.project!==c.params.id) throw missing('Project');
      return store.project(owner(c),c.params.id);
    },
    projectCreate:c=>store.createProject(owner(c),c.body),projectPatch:c=>store.changeProject(owner(c),c.params.id,c.body),
    projectDelete:c=>store.setProjectStatus(owner(c),owner(c),c.params.id,'deleted'),
    keyList:c=>store.all(`SELECT * FROM dev_keys WHERE owner=? AND (? IS NULL OR project=?) ORDER BY created DESC LIMIT ? OFFSET ?`,
      owner(c),c.query.project || null,c.query.project || null,c.query.limit,c.query.offset).map(store.viewKey),
    keyCreate:c=>store.newKey(owner(c),c.body),keyDelete:c=>store.revokeKey(owner(c),owner(c),c.params.id),
    rotateKey:c=>store.newKey(owner(c),c.body,c.params.id),
    apiUsage:usage,
    apiLogs:c=>store.all(`SELECT id,project,method,operation,status,elapsed,at FROM dev_requests WHERE owner=?
      AND (? IS NULL OR project=?) AND (? IS NULL OR status=?) ORDER BY at DESC LIMIT ? OFFSET ?`,
      owner(c),c.actor.project || c.query.project || null,c.actor.project || c.query.project || null,c.query.status || null,
      c.query.status || null,c.query.limit,c.query.offset),
    tickets:c=>pages(cloud().care.tickets(owner(c),false).filter(t=>!c.query.state || c.query.state==='all' || t.state===c.query.state),c.query),
    ticketNew(c) {
      if (c.body.orderId) getOrder(c,c.body.orderId);
      let row;try { row=cloud().care.createTicket(owner(c),c.body.category,c.body.message,c.body.orderId); }
      catch (err) { if (err.status) throw err; throw fail(409,'TICKET_LIMIT','Tiket belum dapat dibuat. Periksa batas tiket.'); }
      return row;
    },
    ticket(c) {
      const svc=cloud();let ticket;
      try { ticket=svc.care.getTicket(c.params.id,owner(c),false); } catch { throw missing('Tiket'); }
      return {...ticket,messages:pages(svc.care.messages(c.params.id,owner(c),false),c.query)};
    },
    ticketReply(c) {
      const svc=cloud();let ticket;try { ticket=svc.care.getTicket(c.params.id,owner(c),false); } catch { throw missing('Tiket'); }
      if (ticket.state!=='open') throw fail(409,'TICKET_CLOSED','Tiket sudah ditutup.');
      svc.care.reply(ticket.id,owner(c),false,c.body.message);
      return {ticketId:ticket.id,accepted:true};
    },
    notifications:c=>({preferences:cloud().care.preferences(owner(c)),announcements:cloud().care.announcements().map(a=>only(a,['id','title','body','starts_at','ends_at']))}),
    announcements:()=>(getCloud()?.care.announcements() || []).map(a=>only(a,['id','title','body','starts_at','ends_at'])),
    status:currentStatus,
    async backups(c) {
      const s=await ownPanel(c,c.query.serverId);
      return pages((await ensurePanel('client').listServerBackups(panelId(s))).map(backupView),c.query);
    },
    async backupCreate(c) {
      const s=await ownPanel(c,c.body.serverId);
      return backupView(await ensurePanel('client').createServerBackup(panelId(s),c.body.name));
    },
    async backup(c) {
      const s=await ownPanel(c,c.query.serverId);
      const list=await ensurePanel('client').listServerBackups(panelId(s));
      const match=list.find(r=>r.uuid===c.params.id);
      if (!match) throw missing('Backup');
      return backupView(match);
    },
    async backupDelete(c) {
      const s=await ownPanel(c,c.query.serverId);
      const target=panelId(s),api=ensurePanel('client');
      if (!(await api.listServerBackups(target)).some(v=>v.uuid===c.params.id)) throw missing('Backup');
      await api.deleteServerBackup(target,c.params.id);
      return {id:c.params.id,deleted:true};
    },
    monitoring:c=>{const all=orders(c);return {total:all.length,recorded:all.filter(o=>o.state==='active').length,
      needingAction:all.filter(o=>attention.has(o.state)).length,statusDefinition:'recorded is not a provider uptime assertion'};},
    async monitoringServers(c) {
      return Promise.all(pages(instanceOrders(c).filter(o=>o.state==='active'),{...c.query,limit:Math.min(10,c.query.limit)})
        .map(async o=>{try{return await vpsDetails(c,o.id);}catch{return {...orderView(o),instance:{status:'UNKNOWN'}};}}));
    },
    monitoringAlerts:c=>pages(orders(c).filter(o=>attention.has(o.state)).map(orderView),c.query),
    monitoringHistory:c=>pages(orders(c).flatMap(o=>cloudLogs(o.id)).sort((a,b)=>b.at-a.at),c.query),
    monitoringHealth:healthData,
    async adminOverview() {
      const users=await db.getAllUsers(), svc=getCloud();
      const api=store.usage(null,store.now()-DAY);
      return {users:users.length,activeUsers:users.filter(u=>Date.parse(u.lastActive)>=store.now()-30*DAY).length,
        ...svc?.platformSummary(),billing:svc?.experience.summary(30) || null,providers:svc?.accounts.all(0).map(accountView) || [],
        projects:store.get("SELECT COUNT(*) AS n FROM dev_projects WHERE status='active'").n,
        pendingWithdrawals:(await db.getPendingWithdrawals()).length,apiRequests:api.requests,
        apiErrorRate:api.requests ? api.errors/api.requests : 0,health:healthData()};
    },
    async adminUsers(c) {
      const qry=(c.query.q || '').toLowerCase();
      const base=(await db.getAllUsers()).filter(u=>!qry || [u.telegramId,u.username,u.firstName,u.lastName].some(s=>String(s || '').toLowerCase().includes(qry)));
      const rank=u=>db.isOwner(u.telegramId).then(async value=>value ? 'owner' : await db.isAdmin(u.telegramId) ? 'admin':'user');
      if (!c.query.role) return Promise.all(pages(base,c.query).map(async u=>({...only(u,['telegramId','username','firstName','lastName','joinedAt','lastActive']),role:await rank(u)})));
      const picked=[];
      for (const u of base) if (await rank(u)===c.query.role) picked.push({...only(u,['telegramId','username','firstName','lastName','joinedAt','lastActive']),role:c.query.role});
      return pages(picked,c.query);
    },
    async adminTransactions(c) {
      const cloudRows=(getCloud()?.commerce.staffOrders() || []).filter(o=>!o.config.staffProvision).map(o=>invoice(c,o));
      const deposits=(await db.read('deposits')).slice(-100).map(depositView);
      return pages([...cloudRows,...deposits].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)),c.query);
    },
    adminWithdrawals:async c=>pages((await db.read('withdrawals')).slice().reverse().map(r=>only(r,['id','telegramId','amount','status','createdAt'])),c.query),
    adminProviders:c=>pages(cloud().accounts.all(0).map(accountView),c.query),
    adminAudit:c=>pages([
      ...store.all('SELECT * FROM dev_audit ORDER BY at DESC LIMIT ?',c.query.limit+c.query.offset).map(auditLog),
      ...(getCloud()?.logs() || []).map(auditLog),
    ].sort((a,b)=>b.at-a.at),c.query),
    adminAnalytics:c=>({...store.usage(null,store.now()-(c.query.days || 30)*DAY),orders:getCloud()?.experience.summary(c.query.days || 30) || null}),
    adminRevenue:c=>cloud().experience.summary(c.query.days || 30),
    adminHealth:healthData,
    adminSettings:()=>({network:config.safe(),payment:getCloud()?.configuration.gatewayStatus() || null,
      walletSharing:'bot worker',usage:store.policy()}),
    hooks:c=>store.all('SELECT * FROM dev_hooks WHERE owner=? ORDER BY created DESC LIMIT ? OFFSET ?',
      owner(c),c.query.limit,c.query.offset).map(hooks.view),
    hookCreate:c=>hooks.create(owner(c),c.body),hookPatch:c=>hooks.patch(owner(c),c.params.id,c.body),
    hookDelete:c=>hooks.patch(owner(c),c.params.id,{enabled:false}),
    hookTest:c=>{const h=hooks.get(owner(c),c.params.id);const id=hooks.emit(owner(c),'webhook.test',h.id,undefined,undefined,h.id);
      if (!id) throw fail(409,'WEBHOOK_DISABLED','Webhook tidak aktif.');return {id,status:'queued'};},
    deliveries:c=>{hooks.get(owner(c),c.params.id);return store.all(`SELECT event,attempts,next,status,response_status,updated FROM dev_deliveries
      WHERE hook=? ORDER BY updated DESC LIMIT ? OFFSET ?`,c.params.id,c.query.limit,c.query.offset);},
    async adminUser(c) {
      const {uid,u}=await legacyUserId(c.params.id);
      return {...only(u,['telegramId','username','firstName','lastName','joinedAt','lastActive']),balance:await db.getBalance(uid),
        suspended:Boolean(await db.isBlacklisted(uid,{cleanup:false})),
        ...(store.get('SELECT owner FROM dev_controls WHERE owner=?',uid) && { controlledByPortal:true })};
    },
    async adminUserAccess(c) {
      const {uid}=await legacyUserId(c.params.id);
      if (await db.isAdmin(uid)) throw fail(403,'FORBIDDEN','Akun staf tidak dapat ditangguhkan dari portal.');
      return store.accountControl(owner(c),uid,c.body.suspended);
    },
    adminLimits:c=>store.savePolicy(owner(c),c.body),
    adminProjects:c=>store.all("SELECT * FROM dev_projects WHERE status<>'deleted' ORDER BY updated DESC LIMIT ? OFFSET ?",c.query.limit,c.query.offset),
    adminProject:c=>{const p=store.get('SELECT owner FROM dev_projects WHERE id=?',c.params.id);if (!p) throw missing('Project');
      return store.setProjectStatus(owner(c),p.owner,c.params.id,c.body.suspended?'suspended':'active');},
    adminKeys:c=>store.all('SELECT * FROM dev_keys ORDER BY created DESC LIMIT ? OFFSET ?',c.query.limit,c.query.offset).map(store.viewKey),
    adminKey:c=>{const k=store.get('SELECT owner FROM dev_keys WHERE id=?',c.params.id);if (!k) throw missing('API key');return store.revokeKey(owner(c),k.owner,c.params.id);},
    adminProvider:c=>{
      const a=account(c.params.id);
      if (c.body.name!==undefined && !/^[\p{L}\p{N} _.-]{1,48}$/u.test(c.body.name)) throw fail(400,'VALIDATION','Nama akun tidak valid.');
      return accountView(cloud().accounts.setAccount(0,a.id,c.body,owner(c)));
    },
    adminProviderTest:async c=>accountView(await cloud().accounts.health(0,account(c.params.id).id,owner(c))),
    grants:c=>store.all('SELECT * FROM dev_dns_grants ORDER BY created DESC LIMIT ? OFFSET ?',c.query.limit,c.query.offset),
    async grantCreate(c) {
      const {owner:uid,account:aid,zone}=c.body;
      if (!await db.getUser(uid)) throw missing('Pengguna');
      if (account(aid).provider!=='cloudflare') throw fail(409,'CAPABILITY_UNAVAILABLE','REST DNS memakai zona Cloudflare.');
      const verified=await cloud().dns.zone(0,aid,zone);
      return store.tx(()=>{
        const id=randomUUID();
        if (!store.run('INSERT OR IGNORE INTO dev_dns_grants VALUES (?,?,?,?,?)',id,uid,aid,verified.id,store.now())) {
          throw fail(409,'GRANT_EXISTS','Zona sudah diberikan kepada pengguna.');
        }
        store.audit(owner(c),'dns.grant',id);
        return {id,owner:uid,zone:verified.id};
      });
    },
    grantDelete:c=>store.tx(()=>{
      if (!store.run('DELETE FROM dev_dns_grants WHERE id=?',c.params.id)) throw missing('Grant DNS');
      store.audit(owner(c),'dns.revoke',c.params.id);return {id:c.params.id,deleted:true};
    }),
    deployments:()=>({config:config.safe(),health:healthData(),domains:store.all('SELECT * FROM dev_deployments ORDER BY created DESC LIMIT 100')}),
    domainCreate:c=>{
      const host=c.body.hostname.toLowerCase().replace(/\.$/,'');
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i.test(host) ||
        /\.(local|localhost|internal|invalid|test|example|onion)$/i.test(host)) throw fail(400,'VALIDATION','Gunakan hostname DNS publik.');
      return store.tx(()=>{
        const id=randomUUID(),challenge='apxid='+randomBytes(24).toString('base64url');
        if (!store.run('INSERT OR IGNORE INTO dev_deployments VALUES (?,?,?,?,?,NULL)',id,host,c.body.method,challenge,store.now())) {
          throw fail(409,'DOMAIN_EXISTS','Hostname sudah terdaftar.');
        }
        store.audit(owner(c),'deployment.domain.registered',id);
        return {id,hostname:host,txtName:'_apxid-verification.'+host,challenge};
      });
    },
    async domainVerify(c) {
      const d=store.get('SELECT * FROM dev_deployments WHERE id=?',c.params.id);
      if (!d) throw missing('Deployment');
      let matched=false;
      try { matched=(await lookupTxt('_apxid-verification.'+d.hostname)).some(a=>a.join('')===d.challenge); } catch { /* not proved */ }
      if (!matched) throw fail(409,'DNS_UNVERIFIED','TXT belum cocok pada resolver. Coba lagi setelah propagasi.');
      if (!store.run('UPDATE dev_deployments SET verified=? WHERE id=? AND challenge=?',store.now(),d.id,d.challenge)) throw missing('Deployment');
      store.audit(owner(c),'deployment.domain.verified',d.id);
      return {id:d.id,hostname:d.hostname,verified:true,routingConfigured:false};
    },
    domainDelete:c=>store.tx(()=>{
      if (!store.run('DELETE FROM dev_deployments WHERE id=?',c.params.id)) throw missing('Deployment');
      store.audit(owner(c),'deployment.domain.removed',c.params.id);
      return {id:c.params.id,deleted:true};
    }),
    marketplace:()=>({version:'v1',plans:[{...store.policy(),status:'active'},...plans.slice(1)],catalog:apiIndex(),webhookEvents:hooks.types}),
    job:c=>jobStatus(store,getCloud(),owner(c),c.params.id,c.actor.project),
    jobList,
  };
}

module.exports={actions};
