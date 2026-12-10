'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const {createHmac}=require('node:crypto');
const {once}=require('node:events');
const {openDeveloper, FREE, DAY, MINUTE}=require('../services/developer/store');
const {groups,openapi}=require('../services/developer/contract');
const {createHttp}=require('../services/developer/http');
const {readConfig}=require('../services/developer/config');
const {createHooks,signing}=require('../services/developer/webhooks');
const {createPortalCommand}=require('../services/developer/telegram');
const {drainCheckouts}=require('../services/developer/jobs');
const {vault}=require('../services/cloud/storage');
const {templates}=require('../services/developer/templates');

const nodeSQLite=Number(process.versions.node.split('.')[0])>=23 ||
  (()=>{try{return Boolean(require('node:sqlite').DatabaseSync);}catch{return false;}})();
const sqliteTest=nodeSQLite?test:test.skip;
const actors=new Map([[10,{telegramId:10,firstName:'Buyer Ten',balance:25000}],[11,{telegramId:11,firstName:'Other',balance:70000}],
  [90,{telegramId:90,firstName:'Admin'}],[99,{telegramId:99,firstName:'Owner'}]]);
const fixtureDb={
  getUser:async id=>actors.get(id),isOwner:async id=>id===99,isAdmin:async id=>[90,99].includes(id),
  isBlacklisted:async()=>false,getAllUsers:async()=>[...actors.values()],
  getBalance:async id=>actors.get(id)?.balance || 0,getWalletHistory:async()=>[],
  getUserDeposits:async()=>[],getPendingWithdrawals:async()=>[],read:async()=>[],
  getUserServers:async id=>id===10?[{serverId:4,identifier:'abc123',serverName:'App',password:'fixture-secret'}]:[],
  getAllServers:async()=>[{serverId:4,identifier:'abc123',serverName:'App'}],
};
const offer={provider:'civo',region:'SG1',size:'g3.small',cpu:2,ram:4096,storage:64,image:'noble',os:'Ubuntu 24.04',
  tier:'SUBSLOW',days:30,amount:5000,state:'AVAILABLE',network:'private-network',accountId:'provider-10'};
const checkout={provider:'civo',region:'SG1',size:'g3.small',image:'noble',tier:'SUBSLOW',duration:30,hostname:'api-client',expectedAmount:5000};
const providerAccount={id:'cf-admin',provider:'cloudflare',name:'Authorized',health:'healthy',enabled:1,info:'private',checked_at:1};

async function fixture(t) {
  let time=Date.now();
  const store=openDeveloper(':memory:',()=>time);
  const state={recordCalls:0,charges:0,requests:[],blocked:new Set(),providerWrite:0,orders:new Map(),records:[],
    panelCalls:[],syncCalls:0,prefs:{ticket:true,ready:true,expiry:true}};
  const add=id=>state.orders.set(id,{id,customer:id==='vps-alice'?10:11,state:'active',paid_at:time-2000,created_at:time-5000,
    updated_at:time-2000,amount:5000,config:{...offer,hostname:id,network:'do-not-expose-network',rdpBuyerKey:'public-not-needed'}});
  add('vps-alice');add('vps-bob');
  const hooks=createHooks({store,vault:vault('a'.repeat(64)),origins:['https://hooks.example.com'],
    lookup:async host=>host==='hooks.example.com'?['93.184.216.34']:[],send:async(url,ip,headers,body)=>{
      state.requests.push({url,ip,headers,body});return 200;
    }});
  const fakeCloud={
    commerce:{
      catalog:async()=>({items:[offer]}), checkoutMethods:()=>({wallet:true,qris:false}),
      order:id=>state.orders.get(id), orders:uid=>[...state.orders.values()].filter(r=>r.customer===uid),staffOrders:()=>[...state.orders.values()],
      instanceAction:async(uid,id,action)=>{
        if(state.orders.get(id)?.customer!==uid)throw new Error('wrong owner');
        if(action!=='details')state.providerWrite++;
        return {id:'provider-'+id,status:'ACTIVE',hostname:id,password:'must-not-leak'};
      },
      payWallet:async(uid,id)=>{state.charges++;state.orders.set(id,{id,customer:uid,state:'paid',config:{paymentMethod:'wallet'}});},
      finishWallet:async()=>{},
      sync:async id=>{state.syncCalls++;return {order:state.orders.get(id)};},
      payment:()=>({payable:5000,reference:'internal-qr-ref',qr_envelope:'must-not-leak'}),
    },
    dns:{
      zone:async(_,acct,z)=>{if(acct!=='cf-admin'||z!=='zone-shared')throw new Error('wrong grant');return {id:z,name:'tenant.example.com'};},
      records:async()=>state.records,
      write:async(_scope,_actor,_acct,_zone,method,id,body)=>{
        state.recordCalls++;
        if(method==='DELETE'){state.records=state.records.filter(r=>r.id!==id);return {};}
        const row={id:id || 'r1',...body,name:body.name.includes('.')?body.name:body.name+'.tenant.example.com'};
        state.records=state.records.filter(r=>r.id!==row.id).concat(row);return row;
      },
    },
    care:{announcements:()=>[], preferences:()=>state.prefs,setPreferences:(_u,patch)=>{Object.assign(state.prefs,patch);return state.prefs;},
      tickets:()=>[], getTicket:()=>{throw new Error('missing');}},
    accounts:{all:()=>[providerAccount],get:(_,id)=>id==='cf-admin'?providerAccount:null,health:async()=>providerAccount,
      change:()=>{state.providerWrite++;}},
    configuration:{gatewayStatus:()=>({ready:true,source:'server'})}, experience:{summary:()=>({collected:5000})},
    platformSummary:()=>({vps:2,pendingPayments:0,vpsRecordedActive:2}),
    logs:()=>[],
  };
  const db={...fixtureDb,isBlacklisted:async id=>state.blocked.has(id)};
  const config={tlsPaths:{},base:new URL('http://localhost'),safe:()=>({internalPort:4182}),
    allowedOrigins:['https://developer.example.com'],allowAuth:()=>true,panelConfigured:{application:true,client:true}};
  const panel={getServerById:async()=>({id:4,name:'App',environment:{token:'secret'}}),
    getServerStatus:async(id)=>{state.panelCalls.push(id);return {current_state:'running',resources:{memory_bytes:1048,env:'secret'}};},
    listServerBackups:async()=>[{uuid:'backup-id',name:'Daily',bytes:10,downloadUrl:'private'}],
  };
  const server=createHttp({store,db,getCloud:()=>fakeCloud,panel,config,hooks,
    lookupTxt:async()=>[ [store.get('SELECT challenge FROM dev_deployments')?.challenge || ''] ]});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));store.close();});
  let nonce=0;
  async function call(route, options={}) {
    const headers={};
    if(options.bearer)headers.Authorization='Bearer '+options.bearer;
    if(options.session){
      headers.Cookie=options.session.cookie;
      if(options.csrf!==false)headers['X-CSRF-Token']=options.session.csrf;
    }
    if(options.origin!==false)headers.Origin=options.origin || 'http://localhost';
    if(options.data!==undefined)headers['Content-Type']='application/json';
    if(options.nonce)headers['Idempotency-Key']=options.nonce===true?'attempt-'+(++nonce):options.nonce;
    Object.assign(headers,options.headers);
    const response=await fetch(base+route,{method:options.method || 'GET',headers,
      ...(options.data!==undefined&&{body:JSON.stringify(options.data)})});
    const body=options.raw?await response.text():await response.json();
    return {status:response.status,data:body.data,error:body.error,body,headers:response.headers};
  }
  async function login(uid) {
    const code=store.issueLogin(uid);
    const res=await call('/auth/exchange',{method:'POST',data:{code}});
    assert.equal(res.status,200);
    return {cookie:res.headers.get('set-cookie').split(';')[0],csrf:res.data.csrf,code};
  }
  return {store,db,state,call,login,base,config,hooks,cloud:fakeCloud,advance:ms=>{time+=ms;}};
}
const v='/api/v1';

test('registry preserves exact advertised boundaries and lists 100 main operations plus extensions',()=>{
  assert.equal(groups[0].path,v+'/users/me');
  assert.equal(groups[99].path,v+'/admin/settings');
  assert.equal(new Set(groups.map(r=>r.method+' '+r.path)).size,groups.length);
  const spec=openapi();
  assert.equal(spec.openapi,'3.1.0');
  assert.equal(Object.values(spec.paths).flatMap(Object.values).length,groups.length);
  for(const r of groups) {
    const doc=spec.paths[r.path][r.method.toLowerCase()];
    assert.equal(doc['x-apxid-availability'],r.available?'active':'planned');
    assert(doc.responses[r.available?r.status||200:501]);
    if(r.idempotent)assert(doc.parameters.some(p=>p.name==='Idempotency-Key'&&p.required));
  }
});

sqliteTest('private Telegram code is single use, protected, bound to registered user, and CSRF blocks write',async t=>{
  const f=await fixture(t);
  const privateReplies=[];
  const portal=createPortalCommand({getStore:()=>f.store,legacy:f.db,getConfig:()=>({base:new URL('https://portal.example.com')})});
  await portal({chat:{type:'group'},from:{id:10},reply:async(text,opts)=>privateReplies.push({text,opts})});
  assert(!privateReplies[0].text.includes('apx_login_'));
  await portal({chat:{type:'private'},from:{id:10},reply:async(text,opts)=>privateReplies.push({text,opts})});
  assert.equal(privateReplies[1].opts.protect_content,true);
  const code=/apx_login_\S+/.exec(privateReplies[1].text)[0];
  const first=await f.call('/auth/exchange',{method:'POST',data:{code}});
  assert.equal(first.status,200);
  assert.match(first.headers.get('set-cookie'),/HttpOnly; SameSite=Strict/);
  assert.equal((await f.call('/auth/exchange',{method:'POST',data:{code}})).status,401);
  const session={cookie:first.headers.get('set-cookie').split(';')[0],csrf:first.data.csrf};
  assert.equal((await f.call(v+'/developer/projects',{session,method:'POST',data:{name:'x'},csrf:false})).error.code,'CSRF');
  assert.equal((await f.call(v+'/developer/projects',{session,method:'POST',data:{name:'x'},origin:'https://evil.example'})).error.code,'CSRF');
  assert.equal((await f.call(v+'/developer/projects',{session,method:'POST',data:{name:'x',owner:99}})).status,400);
  assert.equal((await f.call(v+'/users/me',{session})).data.telegramId,10);
  await f.call('/auth/logout',{method:'POST',session});
  assert.equal((await f.call(v+'/wallet',{session})).status,401);
});

sqliteTest('API keys are one-time secrets, expire, rotate, isolate resources and cannot reach admin',async t=>{
  const f=await fixture(t),alice=await f.login(10),bob=await f.login(11),owner=await f.login(99);
  const project=(await f.call(v+'/developer/projects',{session:alice,method:'POST',data:{name:'Alice',environment:'testing'}})).data;
  const other=f.store.createProject(10,{name:'Sibling'});
  const issued=await f.call(v+'/developer/api-keys',{session:alice,method:'POST',
    data:{name:'wallet',projectId:project.id,scopes:['billing:read','developer:read'],expiresDays:1}});
  assert.equal(issued.status,201);
  const first=issued.data.secret;
  assert(!JSON.stringify(f.store.all('SELECT * FROM dev_keys')).includes(first));
  const listing=await f.call(v+'/developer/api-keys',{session:alice});
  assert(!JSON.stringify(listing.body).includes(first));
  assert.equal((await f.call(v+'/wallet',{bearer:first})).data.balance,25000);
  assert.equal((await f.call(v+'/vps',{bearer:first})).error.code,'SCOPE_REQUIRED');
  assert.equal((await f.call(v+'/developer/projects/'+other.id,{bearer:first})).status,404);
  assert.equal((await f.call(v+'/developer/projects/'+project.id,{session:bob})).status,404);
  assert.equal((await f.call(v+'/admin/settings',{bearer:first})).status,403);
  assert.equal((await f.call(v+'/admin/settings',{session:owner})).status,200);
  const rotated=await f.call(v+'/developer/api-keys/'+issued.data.id+'/rotate',{session:alice,method:'POST',data:{expiresDays:1}});
  assert.equal(rotated.status,200);
  assert.equal((await f.call(v+'/wallet',{bearer:first})).status,401);
  assert.equal((await f.call(v+'/wallet',{bearer:rotated.data.secret})).status,200);
  f.advance(DAY+100);
  assert.equal((await f.call(v+'/wallet',{bearer:rotated.data.secret})).status,401);
});

sqliteTest('per-key limit records request metadata and never stores authorization or request body',async t=>{
  const f=await fixture(t),session=await f.login(10),project=f.store.createProject(10,{name:'Metered'});
  const key=f.store.newKey(10,{name:'Rate',projectId:project.id,scopes:['billing:read']}).secret;
  for(let i=0;i<FREE.keyPerMinute;i++)assert.equal((await f.call(v+'/wallet',{bearer:key})).status,200);
  const capped=await f.call(v+'/wallet',{bearer:key});
  assert.equal(capped.status,429);
  assert(Number(capped.headers.get('retry-after'))>0);
  const usage=await f.call(v+'/developer/api-usage',{session});
  assert.equal(usage.data.limited,1);
  assert.equal(usage.data.successful,FREE.keyPerMinute);
  assert(Number.isFinite(usage.data.p95Ms));
  assert(!JSON.stringify(f.store.all('SELECT * FROM dev_requests')).includes(key));
  f.advance(MINUTE+5);
  assert.equal((await f.call(v+'/wallet',{bearer:key})).status,200);
});

sqliteTest('VPS and Pterodactyl resources require ownership before contacting adapters',async t=>{
  const f=await fixture(t),alice=await f.login(10),bob=await f.login(11),admin=await f.login(90);
  assert.equal((await f.call(v+'/vps/vps-bob',{session:alice})).status,404);
  assert.equal((await f.call(v+'/vps/vps-bob/reboot',{session:alice,method:'POST',nonce:true})).status,404);
  assert.equal(f.state.providerWrite,0);
  const own=await f.call(v+'/vps/vps-alice',{session:alice});
  assert.equal(own.data.instance.status,'ACTIVE');
  assert(!JSON.stringify(own.body).includes('must-not-leak'));
  assert.equal((await f.call(v+'/pterodactyl/servers/4/resources',{session:bob})).status,404);
  assert.equal(f.state.panelCalls.length,0);
  const resources=await f.call(v+'/pterodactyl/servers/4/resources',{session:alice});
  assert.equal(resources.data.resources.memory_bytes,1048);
  assert.equal((await f.call(v+'/backups/backup-id?serverId=4',{session:alice})).data.name,'Daily');
  assert.equal((await f.call(v+'/pterodactyl/servers/4',{session:alice})).data.live.name,'App');
  assert(!JSON.stringify((await f.call(v+'/pterodactyl/servers',{session:alice})).body).includes('fixture-secret'));
  assert.equal((await f.call(v+'/admin/users?q=Buyer',{session:admin})).data.length,1);
  assert.equal((await f.call(v+'/admin/users',{session:bob})).status,403);
});

sqliteTest('wallet checkout records verified quote once and survives duplicate worker deliveries',async t=>{
  const f=await fixture(t),session=await f.login(10);
  const invalid=await f.call(v+'/vps',{session,method:'POST',nonce:'checkout-bad',data:{...checkout,expectedAmount:10}});
  assert.equal(invalid.status,409);
  const replay=await f.call(v+'/vps',{session,method:'POST',nonce:'checkout-bad',data:{...checkout,expectedAmount:10}});
  assert.equal(replay.error.code,'OFFER_CHANGED');
  const request={session,method:'POST',nonce:'checkout-one',data:checkout};
  const first=await f.call(v+'/vps',request);
  assert.equal(first.status,202);
  assert.equal(f.state.charges,0,'The web has never debited the wallet');
  assert.equal((await f.call(v+'/vps',request)).data.id,first.data.id);
  assert.equal((await f.call(v+'/vps',{...request,data:{...checkout,hostname:'changed'}})).error.code,'IDEMPOTENCY_CONFLICT');
  const strangers=await f.login(11);
  assert.equal((await f.call(v+'/developer/jobs/'+first.data.id,{session:strangers})).status,404);
  await Promise.all([drainCheckouts(f.store,f.cloud,f.db),drainCheckouts(f.store,f.cloud,f.db)]);
  assert.equal(f.state.charges,1);
  const result=await f.call(v+'/developer/jobs/'+first.data.id,{session});
  assert.equal(result.data.orderState,'paid');
  assert.equal(result.data.state,'accepted');
});

sqliteTest('only Owner delegates DNS zone and DNS mutations are tenant scoped and idempotent',async t=>{
  const f=await fixture(t),alice=await f.login(10),bob=await f.login(11),admin=await f.login(90),owner=await f.login(99);
  const body={owner:10,account:'cf-admin',zone:'zone-shared'};
  assert.equal((await f.call(v+'/admin/dns-grants',{session:admin,method:'POST',nonce:true,data:body})).status,403);
  const g=(await f.call(v+'/admin/dns-grants',{session:owner,method:'POST',nonce:true,data:body})).data;
  const dns=v+'/domains/'+g.id+'/records';
  assert.equal((await f.call(dns,{session:bob})).status,404);
  const req={session:alice,method:'POST',nonce:'make-dns-once',data:{name:'demo',type:'A',content:'192.0.2.2',ttl:300}};
  const first=await f.call(dns,req);
  assert.equal(first.status,201);
  assert.equal((await f.call(dns,req)).data.id,first.data.id);
  assert.equal(f.state.recordCalls,1);
  const check=await f.call(v+'/subdomains/check',{session:alice,method:'POST',data:{domainId:g.id,label:'demo'}});
  assert.equal(check.data.exists,true);
  assert.equal((await f.call(v+'/dns/records/'+first.data.id,{session:bob})).status,404);
  await f.call(v+'/admin/dns-grants/'+g.id,{session:owner,method:'DELETE'});
  assert.equal((await f.call(dns,{session:alice})).status,404);
});

sqliteTest('signed webhook test uses the pinned peer, redacts secret, and refuses non-allowlisted and non-public destinations',async t=>{
  const f=await fixture(t),session=await f.login(10);
  const project=f.store.createProject(10,{name:'Hook'});
  const payload={projectId:project.id,url:'https://hooks.example.com/a',events:['payment.success']};
  const rejected=await f.call(v+'/developer/webhooks',{session,method:'POST',data:{...payload,url:'https://unknown.example.com/a'}});
  assert.equal(rejected.error.code,'WEBHOOK_ORIGIN');
  const hook=(await f.call(v+'/developer/webhooks',{session,method:'POST',data:payload})).data;
  assert(!JSON.stringify(f.store.all('SELECT * FROM dev_hooks')).includes(hook.secret));
  assert(!JSON.stringify((await f.call(v+'/developer/webhooks',{session})).body).includes(hook.secret));
  const queued=await f.call(v+'/developer/webhooks/'+hook.id+'/test',{session,method:'POST',nonce:true});
  assert.equal(queued.data.status,'queued');
  await f.hooks.drain();
  const sent=f.state.requests[0],ts=Number(sent.headers['X-APXID-Signature'].split(',')[0].slice(2));
  const expected=createHmac('sha256',hook.secret).update(ts+'.'+sent.body).digest('hex');
  assert.equal(sent.headers['X-APXID-Signature'],'t='+ts+',v1='+expected);
  assert.equal(signing(hook.secret,ts,sent.body),sent.headers['X-APXID-Signature']);
  assert.equal(sent.ip,'93.184.216.34');
  assert.equal(JSON.parse(sent.body).type,'webhook.test');
  assert.equal((await f.call(v+'/developer/webhooks/'+hook.id+'/deliveries',{session})).data[0].status,'delivered');
  const forbidden=createHooks({store:f.store,vault:vault('a'.repeat(64)),origins:['https://hooks.example.com'],
    lookup:async()=>['93.184.216.34','127.0.0.1'],send:async()=>assert.fail('No HTTP to invalid resolution')});
  f.hooks.emit(10,'payment.success','order-id');
  await forbidden.drain();
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM dev_deliveries WHERE status='failed'").count,1);
});

sqliteTest('deployment proves DNS ownership without claiming a route or tunnel was activated',async t=>{
  const f=await fixture(t),owner=await f.login(99);
  const invalid=await f.call(v+'/admin/deployments',{session:owner,method:'POST',nonce:true,data:{hostname:'127.0.0.1',method:'direct'}});
  assert.equal(invalid.status,400);
  const created=await f.call(v+'/admin/deployments',{session:owner,method:'POST',nonce:true,
    data:{hostname:'portal.example.com',method:'cloudflare-tunnel'}});
  assert.equal(created.status,201);
  assert.equal(created.data.txtName,'_apxid-verification.portal.example.com');
  const verified=await f.call(v+'/admin/deployments/'+created.data.id+'/verify',{session:owner,method:'POST',nonce:true});
  assert.deepEqual(verified.data,{id:created.data.id,hostname:'portal.example.com',verified:true,routingConfigured:false});
});

test('public origin, proxy rules, local development and template archive',()=>{
  assert.throws(()=>readConfig({APX_WEB_PUBLIC_URL:'http://203.0.113.4:3000'}),/HTTPS/);
  assert.throws(()=>readConfig({APX_WEB_PORT:'90000'}),/65535/);
  const production=readConfig({APX_WEB_PUBLIC_URL:'https://cloud.example.com',APX_WEB_TRUSTED_PROXIES:'127.0.0.1'});
  const req={socket:{remoteAddress:'127.0.0.1'},headers:{host:'cloud.example.com','x-forwarded-proto':'https'}};
  assert.equal(production.allowAuth(req),true);
  assert.equal(production.allowAuth({...req,socket:{remoteAddress:'192.0.2.4'}}),false);
  assert.equal(production.allowAuth({...req,headers:{...req.headers,host:'evil.example.com'}}),false);
  const loop=readConfig({APX_WEB_PUBLIC_URL:'http://localhost:3000',APX_WEB_LOCAL_HTTP:'1'});
  assert.equal(loop.allowAuth({socket:{remoteAddress:'127.0.0.1'},headers:{host:'localhost:3000'}}),true);
  assert.equal(loop.allowAuth({socket:{remoteAddress:'192.0.2.4'},headers:{host:'localhost:3000'}}),false);
  assert.equal(templates.size,10);
  for(const item of templates.values()) {
    const bytes=item.archive();
    assert.equal(bytes.readUInt32LE(0),0x04034b50);
    assert(bytes.includes(Buffer.from('.env.example')));
    assert(!bytes.includes(Buffer.from('apx_key_')));
  }
});

sqliteTest('planned paths have no handler and active protected routes reject unauthenticated callers', async t=>{
  const f=await fixture(t);
  for(const route of groups) {
    const url=route.path.replace(/\{\w+\}/g,'resource')+
      (route.requiredQuery?.length?'?'+route.requiredQuery.map(k=>k+'=resource').join('&'):'');
    const res=await f.call(url,{method:route.method});
    if(!route.available) assert.equal(res.status,501,route.operation);
    else if(route.scope==='public')assert.equal(res.status,200,route.operation);
    else assert([401,429].includes(res.status),route.operation+':'+res.status);
  }
});

sqliteTest('webhook outbox retries within its lease and records redirect as failure without following it',async t=>{
  const f=await fixture(t);
  const project=f.store.createProject(10,{name:'Sequential'});
  let requests=0;
  const hooks=createHooks({store:f.store,vault:vault('a'.repeat(64)),origins:['https://hooks.example.com'],
    lookup:async()=>['93.184.216.34'],send:async()=>[++requests===1?503:302][0]});
  const hook=hooks.create(10,{projectId:project.id,url:'https://hooks.example.com/p',events:['ticket.created']});
  const cloud={commerce:{orders:()=>[]},platformEvents:()=>[{id:1,action:'support.created',at:f.store.now(),outcome:'ok',subject:'ticket-id'}]};
  hooks.observeOrders(cloud);hooks.observeOrders(cloud);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM dev_deliveries').n,1);
  await Promise.all([hooks.drain(),hooks.drain()]);
  const row=()=>f.store.get('SELECT * FROM dev_deliveries WHERE hook=?',hook.id);
  assert.equal(row().attempts,1);
  assert.equal(row().status,'queued');
  f.advance(MINUTE);
  await hooks.drain();
  assert.equal(row().status,'failed');
  assert.equal(row().response_status,302);
  assert.equal(requests,2);
});

sqliteTest('owner governance rejects staff suspension, enforces rate policy and blocks risky testing keys',async t=>{
  const f=await fixture(t),owner=await f.login(99),admin=await f.login(90),user=await f.login(10);
  const control=(id,session)=>f.call(v+'/admin/users/'+id+'/access',{session,method:'PATCH',data:{suspended:true},nonce:true});
  assert.equal((await control(10,admin)).status,403);
  assert.equal((await control(90,owner)).status,403);
  assert.equal((await control(10,owner)).data.suspended,true);
  assert.equal((await f.call(v+'/wallet',{session:user})).status,401,'existing web session revoked');
  const rate=await f.call(v+'/admin/settings/limits',{session:owner,method:'PATCH',data:{keyPerMinute:2},nonce:true});
  assert.equal(rate.data.keyPerMinute,2);
  assert.equal((await f.call(v+'/marketplace')).data.plans[0].keyPerMinute,2);
  const project=f.store.createProject(11,{name:'Test',environment:'testing'});
  const bearer=f.store.newKey(11,{projectId:project.id,name:'automation',scopes:['vps:write','vps:read']}).secret;
  assert.equal((await f.call(v+'/vps',{bearer,method:'POST',data:checkout,nonce:true})).error.code,'PRODUCTION_KEY_REQUIRED');
  assert.equal((await f.call(v+'/vps',{bearer})).status,200);
  assert.equal((await f.call(v+'/vps',{bearer})).status,429);
});
