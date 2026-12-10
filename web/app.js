'use strict';

const $=s=>document.querySelector(s);
const main=$('#main'), dialog=$('#dialog');
const state={session:null,catalog:null,search:'',adminTab:'overview', language:'cURL'};
const pages={
  overview:['◈','Overview','/'], market:['▧','API Marketplace','/marketplace'], docs:['⌘','Dokumentasi & Explorer','/docs'],
  builder:['◉','Project Builder','/builder'],status:['◌','Status publik','/status'], projects:['▣','Project & API Keys','/portal'],
  usage:['↗','Usage & Security','/usage'], customer:['▤','Cloud & Billing','/customer'], tickets:['◇','Pusat Bantuan','/support'],
  webhooks:['↻','Webhook','/webhooks'], admin:['⬡','Super Admin','/admin'],
};
const byPath=Object.fromEntries(Object.entries(pages).map(([id,entry])=>[entry[2],id]));
let current=byPath[location.pathname] || 'overview', renderSequence=0, toastTimer;

const el=(tag,cls,content)=>{
  const n=document.createElement(tag);
  if(cls)n.className=cls;
  if(content!==undefined && content!==null)n.textContent=String(content);
  return n;
};
const append=(node,...items)=>{node.append(...items.filter(Boolean));return node;};
const p=(value)=>el('p',null,value);
const badge=(str,theme='')=>el('span','badge '+theme,str);
const pre=(value)=>el('pre',null,typeof value==='string'?value:JSON.stringify(value,null,2));
const btn=(str,fn,cls='')=>{
  const b=el('button','btn '+cls,str);b.type='button';if(fn)b.addEventListener('click',fn);return b;
};
const link=(str,url,cls='')=>{const a=el('a','btn '+cls,str);a.href=url;return a;};
const wrap=(...items)=>append(el('div','actions'),...items);
const empty=(str='Belum ada data.')=>el('div','empty',str);
const rows=(...items)=>append(el('div','stack'),...items);
const title=(label,description)=>append(el('div','page-heading'),el('div','eyebrow','APXID / Developer Cloud'),el('h1',null,label),p(description));
const panel=(...children)=>append(el('div','panel'),...children);
const head=(label,sub,side)=>append(el('div','heading'),append(el('div'),el('h2',null,label),sub&&p(sub)),side);
const section=(label,sub,body,side)=>append(el('section','section'),head(label,sub,side),body);
const stats=(label,value,note)=>append(el('div','card'),el('div','eyebrow',label),el('div','stat',value ?? '—'),p(note || ''));
const num=value=>Number.isFinite(value)?value.toLocaleString('id-ID'):'—';
const money=value=>Number.isFinite(value)?'Rp'+num(value):'—';
const date=v=>v?new Date(v).toLocaleString('id-ID'):'—';

function notify(message) {
  const area=$('#toast');area.textContent=message;area.hidden=false;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>{area.hidden=true;},3800);
}
function show(label,...children) {
  $('#dialogTitle').textContent=label;$('#dialogBody').replaceChildren(...children.filter(Boolean));
  if (!dialog.open) dialog.showModal();
}
$('#closeDialog').addEventListener('click',()=>dialog.close());
dialog.addEventListener('close',()=>$('#dialogBody').replaceChildren());
async function copy(value){try{await navigator.clipboard.writeText(value);notify('Disalin ke clipboard.');}catch{show('Salin teks',pre(value));}}
function issue(e){return el('div','alert',e.message+(e.requestId?' · '+e.requestId:''));}
async function api(path,options={}) {
  const method=options.method || 'GET';
  const headers={};
  if (options.body!==undefined)headers['Content-Type']='application/json';
  if (method!=='GET' && state.session?.csrf)headers['X-CSRF-Token']=state.session.csrf;
  if (options.idempotent)headers['Idempotency-Key']=crypto.randomUUID();
  const response=await fetch(path,{method,headers,credentials:'same-origin',
    ...(options.body!==undefined&&{body:JSON.stringify(options.body)})});
  const payload=await response.json();
  if(!response.ok)throw Object.assign(new Error(payload.error?.message || 'Permintaan tidak dapat diselesaikan.'),
    {status:response.status, code:payload.error?.code,requestId:payload.requestId || payload.error?.requestId,details:payload});
  return payload.data;
}
const v1=(path,opts)=>api('/api/v1'+path,opts);
async function catalog(){return state.catalog ||= await v1('/marketplace');}
async function optional(promise){try{return await promise;}catch(e){return {error:e.message};}}
const navGroups=[
  ['Platform',['overview','market','docs','builder','status']],
  ['Workspace',['projects','usage','customer','tickets','webhooks']],['Operations',['admin']]
];
function nav(){
  const root=$('#nav');root.replaceChildren();
  for(const [name,items] of navGroups){
    const visible=items.filter(id=>id!=='admin'||['owner','admin'].includes(state.session?.role));
    if(!visible.length)continue;
    root.append(el('div','nav-title',name));
    for(const id of visible){
      const [icon,label]=pages[id], b=el('button',id===current?'active':'');
      b.type='button';if(id===current)b.setAttribute('aria-current','page');
      b.append(el('span',null,icon),document.createTextNode(label));
      b.addEventListener('click',()=>go(id));root.append(b);
    }
  }
  $('#crumb').replaceChildren(document.createTextNode('Workspace'),el('span',null,'/'),document.createTextNode(pages[current][1]));
  $('#account').textContent=state.session?'Akun · '+state.session.role:'Masuk lewat Telegram';
}
function sidebar(open){
  $('#sidebar').classList.toggle('open',open);
  $('#menu').setAttribute('aria-expanded',String(open));
}
$('#menu').addEventListener('click',()=>sidebar(!$('#sidebar').classList.contains('open')));
function go(id){current=id;history.pushState({},'',pages[id][2]);sidebar(false);void draw();}
window.addEventListener('popstate',()=>{current=byPath[location.pathname] || 'overview';void draw();});
$('#searchForm').addEventListener('submit',e=>{e.preventDefault();state.search=$('#globalSearch').value.trim();go('docs');});
window.addEventListener('keydown',e=>{if(e.key==='/' && !dialog.open && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)){e.preventDefault();$('#globalSearch').focus();}});

function input(name,caption,value='',type='text',needed=true){
  const n=el('input');n.name=name;n.type=type;n.value=value;n.required=needed;
  return append(el('label'),el('span',null,caption),n);
}
function choice(name,caption,values){
  const n=el('select');n.name=name;
  for(const item of values){const [val,label]=typeof item==='string'?[item,item]:item;const o=el('option',null,label);o.value=val;n.append(o);}
  return append(el('label'),el('span',null,caption),n);
}
function memo(name,caption,value=''){
  const n=el('textarea');n.name=name;n.value=value;return append(el('label'),el('span',null,caption),n);
}
function checks(name,values){
  const r=el('div','grid-form');
  for(const value of values){const i=el('input');i.name=name;i.type='checkbox';i.value=value;r.append(append(el('label','check'),i,document.createTextNode(value)));}
  return r;
}
function edit(fields,label,submit){
  const form=el('form','form');form.append(...fields);
  const b=btn(label,null,'primary');b.type='submit';form.append(b);
  form.addEventListener('submit',async event=>{
    event.preventDefault();b.disabled=true;form.querySelector('.alert')?.remove();
    try{await submit(new FormData(form));}catch(e){form.append(issue(e));}finally{b.disabled=false;}
  });
  return form;
}
function confirmAction(label,body,run){
  show(label,p(body),edit([],'Konfirmasi',async()=>{await run();dialog.close();notify('Perubahan disimpan.');void draw();}));
}
function getLogin(){
  show('Masuk dengan Telegram',p('Dalam chat pribadi bot APXID, kirim /devportal. Tempel kode sekali pakai di sini. Kode berlaku lima menit.'),
    edit([input('code','Kode dari Telegram')],'Masuk',async data=>{
      await api('/auth/exchange',{method:'POST',body:{code:String(data.get('code')).trim()}});
      state.session=await api('/auth/session');
      dialog.close();notify('Sesi Telegram terhubung.');void draw();
    }));
}
$('#account').addEventListener('click',()=>{
  if(!state.session){getLogin();return;}
  show('Sesi APXID',pre({ telegramId:state.session.telegramId,role:state.session.role,berlakuSampai:date(state.session.expires) }),
    wrap(btn('Pengaturan keamanan',()=>{dialog.close();go('usage');}),
        btn('Keluar',async()=>{try{await api('/auth/logout',{method:'POST'});state.session=null;dialog.close();go('overview');}catch(e){$('#dialogBody').append(issue(e));}})));
});
$('#notices').addEventListener('click',async()=>{
  show('Notifikasi',p('Memuat pengumuman…'));
  const result=await optional(state.session ? v1('/notifications') : v1('/announcements'));
  if(!dialog.open)return;
  const list=Array.isArray(result)?result:result.announcements || [];
  show('Notifikasi',result.error?empty(result.error):list.length?rows(...list.map(a=>panel(el('h3',null,a.title),p(a.body)))):empty('Tidak ada pengumuman aktif.'));
});
const gated=()=>append(el('div','panel'),el('h2',null,'Hubungkan akun APXID'),p('Gunakan kode dari Telegram untuk membuka data, project, dan izin akun Anda.'),wrap(btn('Masuk lewat Telegram',getLogin,'primary')));
function grid(cols,...children){return append(el('div','cards'+(cols===2?' two':'')),...children);}
function table(headers,data,projectItem){
  if(!data?.length)return empty();
  const t=el('table','table'),h=el('tr'),b=el('tbody');
  for(const key of headers){const th=el('th',null,key);th.scope='col';h.append(th);}
  t.append(append(el('thead'),h),b);
  for(const value of data){const tr=el('tr');for(const cel of projectItem(value)){const td=el('td');if(cel instanceof Node)td.append(cel);else td.textContent=String(cel ?? '—');tr.append(td);}b.append(tr);}
  return append(el('div','table-wrap'),t);
}
async function overview(root) {
  const data=await optional(catalog());
  const count=(data.catalog || []).length;
  const active=(data.catalog || []).filter(v=>v.available).length;
  root.append(append(el('section','hero'),
    append(el('div'),el('div','eyebrow','Infrastructure for builders'),append(el('h1'),document.createTextNode('Bangun di'),el('br'),el('span',null,'APXID Cloud.')),
      p('Satu workspace untuk project, akses API, layanan cloud, dan operasi yang tersambung ke Telegram.'),
      wrap(btn('Jelajahi API →',()=>go('docs'),'primary'),btn(state.session?'Buka project':'Mulai dengan Telegram',state.session?()=>go('projects'):getLogin))),
    append(el('div','terminal'),append(el('div','terminal-bar'),el('i'),el('i'),el('i'),el('span',null,'  API CONSOLE / V1')),
      pre('$ curl /api/v1/status\n\n{\n  "data": {\n    "web": "ok",\n    "database": "ok"\n  },\n  "requestId": "…"\n}'))));
  root.append(section('Bangun. Hubungkan. Kelola.','Pilih jalur kerja lalu lanjutkan di ruang yang sama.',
    grid(3,stats('Registry API',count||null,'Kontrak dan metadata yang dapat diunduh'),stats('Route diterapkan',active||null,'Terhubung bila layanan terkait siap'),
      stats('Platform','Telegram','Login dan transaksi memakai identitas yang sama'))));
  root.append(section('Mulai dari sini',null,grid(3,
    append(el('div','card'),el('div','eyebrow','01 / Workspace'),el('h3',null,'Project dan akses terpisah'),p('Atur scope serta rotasi key per project.'),btn('Buka Developer Portal',()=>go('projects'))),
    append(el('div','card'),el('div','eyebrow','02 / Reference'),el('h3',null,'Explorer interaktif'),p('Kirim request dengan sesi Anda sendiri.'),btn('Buka dokumentasi',()=>go('docs'))),
    append(el('div','card'),el('div','eyebrow','03 / Build'),el('h3',null,'Starter code'),p('Unduh contoh yang memakai endpoint aktif.'),btn('Buka Project Builder',()=>go('builder'))))));
}
const methodBadge=m=>badge(m,m==='GET'?'ok':m==='DELETE'?'warn':'');
function codeExample(lang,path,method='GET',body) {
  const url=location.origin+path;
  const write=['POST','PATCH','DELETE'].includes(method);
  if(lang==='JavaScript / Node.js')return `const res = await fetch(${JSON.stringify(url)}, {\n  method: "${method}",\n  headers: {Authorization: "Bearer " + process.env.APXID_API_KEY${write?', "Idempotency-Key": crypto.randomUUID()':''}${body?', "Content-Type": "application/json"':''}},${body?'\n  body: JSON.stringify('+JSON.stringify(body)+'),':''}\n});\nconsole.log(await res.json());`;
  if(lang==='Python')return `import os, uuid, requests\nheaders = {"Authorization": "Bearer " + os.environ["APXID_API_KEY"]${write?', "Idempotency-Key": str(uuid.uuid4())':''}}\nr = requests.request("${method}", "${url}", headers=headers${body?', json='+JSON.stringify(body).replaceAll('true','True').replaceAll('false','False').replaceAll('null','None'):''}, timeout=15)\nprint(r.status_code, r.json())`;
  if(lang==='PHP')return `<?php\n$c = curl_init('${url}');\ncurl_setopt_array($c, [CURLOPT_CUSTOMREQUEST => '${method}', CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 15, CURLOPT_HTTPHEADER => ['Authorization: Bearer '.getenv('APXID_API_KEY')${write?", 'Idempotency-Key: '.bin2hex(random_bytes(16))":''}${body?", 'Content-Type: application/json'":''}]${body?", CURLOPT_POSTFIELDS => '"+JSON.stringify(body)+"'":''}]);\necho curl_exec($c);\n`;
  if(lang==='Go')return `package main\nimport ("fmt"; "net/http"; "os"; "io")\nfunc main() {\n  req, _ := http.NewRequest("GET", "${url}", nil)\n  req.Header.Set("Authorization", "Bearer "+os.Getenv("APXID_API_KEY"))\n  r, e := http.DefaultClient.Do(req); if e != nil { panic(e) }; defer r.Body.Close()\n  b, _ := io.ReadAll(r.Body); fmt.Println(string(b))\n}\n`;
  if(lang==='Java')return `import java.net.*;\nimport java.net.http.*;\nclass Main { public static void main(String[] args) throws Exception {\n  var req = HttpRequest.newBuilder(URI.create("${url}")).header("Authorization", "Bearer "+System.getenv("APXID_API_KEY")).build();\n  System.out.println(HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString()).body());\n} }\n`;
  return ['curl -sS -X '+method+' "'+url+'"','  -H \'Authorization: Bearer <APXID_API_KEY>\'',
    ...(write?['  -H \'Idempotency-Key: <unique-request-id>\'']:[]),
    ...(body?['  -H \'Content-Type: application/json\'','  --data \''+JSON.stringify(body)+'\'']:[])].join(' '+String.fromCharCode(92)+'\n');
}
const schemaSample=s=>s.enum?.[0] ?? ({ string:'example',integer:s.minimum || 1,boolean:true,array:[s.items?schemaSample(s.items):'example'],object:s.properties?Object.fromEntries(Object.entries(s.properties).filter(([k])=>s.required?.includes(k)).map(([k,v])=>[k,schemaSample(v)])):{} })[s.type];
function explore(route) {
  const fields=[...route.path.matchAll(/\{(\w+)\}/g)].map(([,k])=>input('p_'+k,'Path · '+k));
  for(const name of Object.keys(route.query || {}))fields.push(input('q_'+name,'Query · '+name,'','text',Boolean(route.requiredQuery?.includes(name))));
  const sample=route.body?schemaSample(route.body):undefined;
  if(sample)fields.push(memo('body','Body JSON',JSON.stringify(sample,null,2)));
  const endpointCode=el('div','stack'),output=el('div','stack');
  const samplePath=route.path.replace(/\{\w+\}/g,'resource-id');
  const select=choice('language','Contoh yang dapat disalin',['cURL','JavaScript / Node.js','Python','PHP']);
  function paintCode(){
    const language=select.querySelector('select').value, example=codeExample(language,samplePath,route.method,sample);
    endpointCode.replaceChildren(pre(example),btn('Salin '+language,()=>copy(example),'small'));
  }
  select.addEventListener('change',paintCode);paintCode();
  const available=route.available;
  const form=available?edit(fields,'Kirim request',async data=>{
    let endpoint=route.path.replace(/\{(\w+)\}/g,(_,key)=>encodeURIComponent(String(data.get('p_'+key))));
    const query=new URLSearchParams();
    for(const k of Object.keys(route.query || {})){const v=data.get('q_'+k);if(v)query.set(k,String(v));}
    if(query.size)endpoint+='?'+query;
    if(route.scope!=='public' && !state.session){output.replaceChildren(issue(new Error('Masuk dahulu untuk menggunakan sesi Anda.')));return;}
    if(route.method!=='GET' && !window.confirm('Operasi ini dapat mengubah data nyata. Kirim request?'))return;
    const raw=sample ? JSON.parse(String(data.get('body'))) : undefined;
    output.replaceChildren(p('Mengirim request…'));
    try {
      const result=await api(endpoint,{method:route.method,body:raw,idempotent:route.idempotent});
      output.replaceChildren(badge('HTTP '+route.status,'ok'),pre({data:result}));
    } catch(e){output.replaceChildren(issue(e),pre(e.details || {}));}
  }):null;
  show(route.summary,wrap(methodBadge(route.method),el('code','value',route.path),badge(available?route.scope:'planned',available?'ok':'warn')),
    p(available?'Request berjalan memakai sesi Anda. Lihat batas aktif di Marketplace.':'Alasan: '+route.reason),
    fields.length?null:el('div','spaced'),form,output,select,endpointCode);
}
async function reference(root,market=false) {
  const meta=await catalog();
  root.append(title(market?'API Marketplace':'Dokumentasi API',market?'Pilih kapabilitas platform dengan akses, harga, dan kuota yang transparan.':
    'OpenAPI 3.1 · referensi versi v1, pembuat request, dan tampilan respons JSON.'));
  if(market)root.append(grid(2,...meta.plans.map(plan=>append(el('article','card'),badge(plan.status,plan.status==='active'?'ok':'warn'),
    el('h3',null,plan.name),p(plan.status==='active'?money(plan.priceIdr)+' · '+plan.projectPerDay+' panggilan/project/hari':'Paket belum dijual.')))));
  const filter=el('input');
  filter.placeholder='Cari route, kategori, atau scope';filter.value=state.search;filter.setAttribute('aria-label','Filter endpoint');
  const coverage=choice('status','Status',['Semua','Aktif','Planned']).querySelector('select');
  coverage.setAttribute('aria-label','Status endpoint');
  const list=el('div','stack'),count=el('small');
  const header=wrap(badge('v1 · stable','ok'),link('OpenAPI JSON','/openapi.json'),link('OpenAPI YAML','/openapi.yaml'),
    btn('Changelog',()=>show('API v1',p('v1.0.0 · Registri REST, akses berbasis project, quota Free, dan portal Telegram. Fitur planned dapat berubah.'))));
  root.append(section('Registry endpoint', 'Endpoint planned terdaftar dalam kontrak tanpa mengeksekusi tindakan.',
    append(el('div','stack'),wrap(filter,coverage,count),list),header));
  const repaint=()=>{
    const look=filter.value.toLowerCase();
    const rows=meta.catalog.filter(r=>(coverage.value==='Semua'||r.available===(coverage.value==='Aktif'))&&
      [r.summary,r.path,r.scope,r.category].join(' ').toLowerCase().includes(look));
    count.textContent=rows.length+' endpoint';
    list.replaceChildren(table(['Metode','Endpoint','Kategori','Izin / Status','Explorer'],rows,r=>[
      methodBadge(r.method),append(el('div'),el('div','value',r.path),el('small',null,r.summary)),r.category,
      badge(r.available?r.scope:'planned',r.available?'ok':'warn'),btn('Buka',()=>explore(r),'small'),
    ]));
  };
  filter.addEventListener('input',repaint);coverage.addEventListener('change',repaint);repaint();
}
const starters=[
  ['vps-management','VPS Management App'],['cloud-monitoring','Cloud Monitoring Dashboard'],['hosting-management','Hosting Management Bot'],
  ['telegram-vps','Telegram VPS Bot'],['dns-management','DNS Management App'],['customer-billing','Customer Billing App'],
  ['server-status','Server Status Dashboard'],['api-integration','API Integration Website'],['resource-monitor','Cloud Resource Monitor'],
  ['portfolio-backend','Developer Portfolio Backend'],
];
function builder(root) {
  const steps=['Kirim /devportal di Telegram dan tukar kode sesi','Buat project dengan nama dan deskripsi','Terbitkan API key project',
    'Pilih scope minimum yang dibutuhkan','Pisahkan development, testing, dan production dengan project atau key berbeda',
    'Simpan URL HTTPS dan API key pada environment lokal','Kirim request GET /api/v1/users/me','Baca data JSON dan requestId',
    'Tangani 401, 403, 429 dan error upstream','Jalankan pengujian pada akun yang Anda kendalikan',
    'Deploy aplikasi dan simpan kredensial di environment host','Tinjau request, kuota, P95, dan cabut key yang tidak dipakai'];
  root.append(title('Build Your First Project','Langkah pertama dari akun Telegram hingga project yang memakai REST API nyata.'));
  const guide=el('ol','stack');steps.forEach(s=>guide.append(el('li',null,s)));
  const examples=el('div','stack'),langs=choice('lang','Bahasa',['cURL','JavaScript / Node.js','Python','PHP','Go','Java']);
  const paint=()=>{const language=langs.querySelector('select').value, example=codeExample(language,'/api/v1/users/me');
    examples.replaceChildren(pre(example),btn('Salin contoh',()=>copy(example)));};
  langs.addEventListener('change',paint);paint();
  root.append(append(el('div','split'),panel(el('h2',null,'12 langkah mulai'),guide),panel(el('h2',null,'Request pertama'),langs,examples)));
  root.append(section('Template Marketplace','Setiap ZIP menyertakan source, README, .env.example dan contoh request.',
    grid(3,...starters.map(([id,name])=>append(el('article','card'),badge('Node.js 24'),el('h3',null,name),p('Starter yang dapat dijalankan dengan API key project sendiri.'),
      link('Unduh template ZIP','/templates/'+id+'.zip'))))));
}
function reveal(response,label='Simpan secret sekarang'){
  show(label,p('Secret lengkap hanya tersedia sekarang. Simpan di pengelola rahasia.'),
    pre(response.secret),btn('Salin secret',()=>copy(response.secret),'primary'));
}
const scopeList=['account:read','account:write','vps:read','vps:write','providers:read','panels:read','backup:read','backup:write','billing:read',
  'billing:write','dns:read','dns:write','support:read','support:write','monitoring:read','developer:read'];
async function projects(root) {
  root.append(title('Developer Portal','Buat project, pisahkan environment, dan kelola API key dengan scope terbatas.'));
  if(!state.session){root.append(gated());return;}
  const [items,keys]=await Promise.all([v1('/developer/projects?limit=100'),v1('/developer/api-keys?limit=100')]);
  function projectForm(old){
    show(old?'Edit project':'Project baru',edit([
      input('name','Nama',old?.name),memo('description','Deskripsi',old?.description),
      choice('category','Kategori',[old?.category,...['general','hosting','automation','dns','monitoring','billing']].filter(Boolean)),
      choice('environment','Environment',[...new Set([old?.environment,'development','testing','production'].filter(Boolean))]),
    ],'Simpan',async data=>{await v1('/developer/projects'+(old?'/'+old.id:''),{method:old?'PATCH':'POST',body:Object.fromEntries(data)});
      dialog.close();notify('Project disimpan.');void draw();}));
  }
  function keyForm(){
    show('Buat API key',edit([
      choice('projectId','Project',items.filter(x=>x.status==='active').map(x=>[x.id,x.name])),
      input('name','Label untuk key'),input('expiresDays','Masa berlaku (hari)','30','number'),checks('scopes',scopeList),
    ],'Terbitkan API key',async data=>{const response=await v1('/developer/api-keys',{method:'POST',body:{
      projectId:data.get('projectId'),name:data.get('name'),expiresDays:Number(data.get('expiresDays')),scopes:data.getAll('scopes')}});
      void draw();reveal(response);}));
  }
  root.append(section('Project saya',null,table(['Nama','Environment','Status','Kelola'],items,i=>[
    i.name,i.environment,badge(i.status,i.status==='active'?'ok':'warn'),wrap(btn('Edit',()=>projectForm(i),'small'),
      btn('Arsipkan',()=>confirmAction('Arsipkan project?','API key project akan dicabut.',()=>v1('/developer/projects/'+i.id,{method:'DELETE'})),'small danger')),
  ]),btn('＋ Project baru',()=>projectForm(),'primary')));
  root.append(section('API keys','Daftar menampilkan prefix tersamarkan dan masa berlaku.',table(['Key','Project','Masa berlaku','Scope','Kelola'],keys,k=>[
    k.name+' · '+k.prefix+'…',items.find(i=>i.id===k.project)?.name || k.project,date(k.expires),k.scopes.join(', '),
    k.revoked?'Dicabut':wrap(btn('Rotasi',()=>show('Rotasi API key?',p('Key lama langsung berhenti berlaku.'),edit([],'Rotasi',async()=>{
      const response=await v1('/developer/api-keys/'+k.id+'/rotate',{method:'POST',body:{}});void draw();reveal(response);
    })),'small'),btn('Cabut',()=>confirmAction('Cabut API key?','Project tetap tersedia.',()=>v1('/developer/api-keys/'+k.id,{method:'DELETE'})),'small danger')),
  ]),btn('＋ API key',keyForm,'primary')));
}
async function usage(root) {
  root.append(title('Usage & Security','Lihat konsumsi API, request yang gagal, dan kontrol sesi.'));
  if(!state.session){root.append(gated());return;}
  const [usage,logs,sessions,profile]=await Promise.all([v1('/developer/api-usage'),v1('/developer/api-logs'),v1('/users/me/sessions'),v1('/users/me')]);
  root.append(grid(3,stats('Requests',num(usage.requests),'7 hari terakhir'),stats('P95',usage.p95Ms==null?'—':usage.p95Ms+' ms','Durasi tercatat'),
    stats('Biaya',money(usage.costIdr),'Paket Free aktif')));
  root.append(section('Traffic',null,table(['Endpoint','Requests'],usage.byEndpoint,r=>[r.operation,num(r.requests)])));
  root.append(section('Riwayat request',null,table(['Request ID','Operasi','Status','Durasi','Waktu'],logs,r=>[r.id,r.method+' '+r.operation,r.status,r.elapsed+' ms',date(r.at)])));
  root.append(section('Sesi web',null,table(['Dibuat','Berakhir','Status','Kelola'],sessions,s=>[
    date(s.created),date(s.expires),s.revoked?'Dicabut':s.current?'Sesi ini':'Aktif',
    s.revoked||s.current?'—':btn('Cabut',()=>confirmAction('Cabut sesi?','Perangkat tersebut harus mengambil kode baru.',()=>v1('/users/me/sessions/'+s.id,{method:'DELETE'})),'small danger')
  ]),btn('Profil developer',()=>show('Edit profil',edit([input('name','Nama tampil',profile.profile.name),memo('bio','Bio',profile.profile.bio)],'Simpan',async form=>{
    await v1('/users/me',{method:'PATCH',body:Object.fromEntries(form)});dialog.close();notify('Profil disimpan.');void draw();
  })))));
}
async function customer(root) {
  root.append(title('Cloud & Billing','Layanan dan mutasi yang tersambung ke akun Telegram.'));
  if(!state.session){root.append(gated());return;}
  const [balance,services,invoices,payments,jobs]=await Promise.all([
    optional(v1('/wallet')),optional(v1('/vps')),optional(v1('/invoices')),optional(v1('/wallet/transactions')),optional(v1('/developer/jobs'))
  ]);
  root.append(grid(3,stats('Saldo bot',money(balance.balance),balance.error || 'IDR · isi saldo lewat Telegram'),
    stats('VPS tercatat',Array.isArray(services)?services.length:'—',services.error || 'Hasil halaman saat ini'),stats('Invoice',Array.isArray(invoices)?invoices.length:'—',invoices.error || 'Hasil halaman saat ini')));
  root.append(section('VPS saya',null,services.error?empty(services.error):table(['Hostname','Region','Spesifikasi','Status','Kelola'],services,v=>[
    v.hostname,v.region,v.ram+' MB · '+v.cpu+' core',v.state,
    v.state==='active'?btn('Detail live',async()=>{show('Detail VPS',p('Memeriksa provider…'));const view=await optional(v1('/vps/'+v.id));if(dialog.open)show('Detail VPS',pre(view));},'small'):'—'
  ]),btn('Buat VPS via API',async()=>{const meta=await catalog();explore(meta.catalog.find(r=>r.operation==='vpsCreate'));})));
  root.append(section('Permintaan pembelian',null,jobs.error?empty(jobs.error):table(['ID pesanan','Status','Keterangan'],jobs,x=>[x.id,x.state,x.issue])));
  root.append(section('Invoice',null,invoices.error?empty(invoices.error):table(['Pesanan','Metode','Nominal','Status'],invoices,r=>[r.id,r.method,money(r.total),r.state])));
  root.append(section('Mutasi saldo',null,payments.error?empty(payments.error):table(['Waktu','Jenis','Mutasi','Saldo setelah'],payments,r=>[date(r.createdAt),r.type,money(r.amount),money(r.balanceAfter)])));
}
async function tickets(root) {
  root.append(title('Pusat Bantuan','Tiket memakai percakapan support Telegram yang sama.'));
  if(!state.session){root.append(gated());return;}
  const list=await v1('/tickets?state=all');
  async function openTicket(ticket){
    show('Tiket',p('Memuat percakapan…'));
    const detail=await optional(v1('/tickets/'+ticket.id));
    if(!dialog.open)return;
    show('Tiket · '+ticket.category,detail.error?empty(detail.error):rows(...detail.messages.map(m=>panel(el('small',null,(m.staff?'Support':'Anda')+' · '+date(m.at)),p(m.text)))),
      detail.state==='open'?edit([memo('message','Balasan')],'Kirim',async data=>{await v1('/tickets/'+ticket.id+'/messages',{method:'POST',body:{message:data.get('message')},idempotent:true});void openTicket(ticket);}):null);
  }
  root.append(section('Tiket saya',null,table(['Kategori','Status','Diperbarui',''],list,t=>[t.category,t.state,date(t.updated_at),btn('Baca',()=>void openTicket(t),'small')]),
    btn('＋ Tiket baru',()=>show('Tiket baru',edit([choice('category','Kategori',['order','vps','dns','other']),memo('message','Pesan')],'Kirim tiket',async data=>{
      await v1('/tickets',{method:'POST',body:Object.fromEntries(data),idempotent:true});dialog.close();notify('Tiket dibuat.');void draw();
    })),'primary')));
}
async function webhooks(root) {
  root.append(title('Webhook','Tujuan HTTPS yang disetujui operator, signature HMAC dan riwayat pengiriman.'));
  if(!state.session){root.append(gated());return;}
  const [list,projects,meta]=await Promise.all([v1('/developer/webhooks'),v1('/developer/projects?limit=100'),catalog()]);
  const eventList=meta.webhookEvents;
  function hookForm(hook){
    const eventControl=checks('events',eventList);
    for(const checkbox of eventControl.querySelectorAll('input'))checkbox.checked=Boolean(hook?.events.includes(checkbox.value));
    show(hook?'Ubah webhook':'Webhook baru',edit([
      !hook&&choice('projectId','Project',projects.map(p=>[p.id,p.name])),input('url','Endpoint HTTPS yang diizinkan',hook?.url,'url'),eventControl,
    ].filter(Boolean),'Simpan webhook',async data=>{
      const result=await v1('/developer/webhooks'+(hook?'/'+hook.id:''),{method:hook?'PATCH':'POST',body:{url:data.get('url'),
        events:data.getAll('events'),...(!hook&&{projectId:data.get('projectId')})}});
      void draw();if(result.secret)reveal(result,'Simpan signing secret');else{dialog.close();notify('Webhook disimpan.');}
    }));
  }
  root.append(section('Endpoint project',null,table(['Tujuan','Event','Status','Kelola'],list,h=>[
    h.url,h.events.join(', '),h.enabled?'Aktif':'Nonaktif',wrap(btn('Edit',()=>hookForm(h),'small'),
      btn(h.enabled?'Nonaktifkan':'Aktifkan',()=>confirmAction('Ubah status webhook?',h.url,()=>v1('/developer/webhooks/'+h.id,{method:'PATCH',body:{enabled:!h.enabled}})),'small'),
      btn('Uji',()=>confirmAction('Kirim uji webhook?',h.url,()=>v1('/developer/webhooks/'+h.id+'/test',{method:'POST',idempotent:true})),'small'),
      btn('Pengiriman',async()=>{show('Riwayat pengiriman',p('Memuat…'));const data=await optional(v1('/developer/webhooks/'+h.id+'/deliveries'));
        if(dialog.open)show('Riwayat pengiriman',data.error?empty(data.error):table(['Event','Status','Percobaan','HTTP'],data,r=>[r.event,r.status,r.attempts,r.response_status]));},'small'))
  ]),btn('＋ Webhook',()=>hookForm(),'primary')));
}

async function admin(root) {
  root.append(title('Super Admin Control Center','Status platform, pengguna, provider, developer, billing, keamanan, dan deployment.'));
  if(!state.session){root.append(gated());return;}
  if(!['owner','admin'].includes(state.session.role)){root.append(empty('Rak ini memerlukan sesi Admin atau Owner.'));return;}
  const owner=state.session.role==='owner';
  const tabs=['overview','users','providers','projects','keys','billing','audit','deployments','settings',...(owner?['DNS grants']:[])];
  root.append(wrap(...tabs.map(key=>btn(key,()=>{state.adminTab=key;void draw();},key===state.adminTab?'primary':'small'))));
  const tab=state.adminTab;
  if(tab==='overview'){
    const overview=await v1('/admin/overview');
    root.append(section('Platform overview','Counter VPS aktif berarti tercatat dalam sistem, bukan verifikasi uptime.',
      grid(3,stats('Pengguna',num(overview.users),num(overview.activeUsers)+' aktif / 30 hari'),
        stats('VPS tercatat',num(overview.vps),num(overview.vpsRecordedActive)+' berstatus aktif dalam database'),
        stats('Pendapatan bruto',money(overview.billing?.collected),'Pembayaran Cloud / 30 hari'),
        stats('API requests',num(overview.apiRequests),'24 jam · '+num(overview.apiErrorRate*100)+'% error'),
        stats('Project aktif',num(overview.projects),overview.providers.length+' akun provider'),
        stats('Perlu diproses',num((overview.pendingPayments || 0)+overview.pendingWithdrawals),'Invoice dan penarikan pending'))));
    root.append(section('Kesehatan',null,pre(overview.health)));
    return;
  }
  if(tab==='settings'){
    const settings=await v1('/admin/settings');
    root.append(section('Pengaturan',null,pre(settings),owner?btn('Ubah kuota API',()=>show('Kuota Free Developer',edit([
      input('keyPerMinute','Permenit per API key',settings.usage.keyPerMinute,'number'),
      input('userPerMinute','Permenit per pengguna',settings.usage.userPerMinute,'number'),
      input('projectPerDay','Perhari per project',settings.usage.projectPerDay,'number'),
    ],'Simpan kuota',async form=>{
      await v1('/admin/settings/limits',{method:'PATCH',idempotent:true,body:Object.fromEntries([...form].map(([k,v])=>[k,Number(v)]))});
      state.catalog=null;dialog.close();void draw();
    })),'primary'):null));return;
  }
  if(tab==='users'){
    const results=el('div');const renderUsers=users=>results.replaceChildren(table(['Telegram','Nama','Peran','Aktivitas','Kelola'],users,
      u=>[u.telegramId,[u.firstName,u.lastName,u.username].filter(Boolean).join(' '),badge(u.role),date(u.lastActive),
      btn('Detail',async()=>{
        show('Pengguna',p('Memuat…'));
        const user=await optional(v1('/admin/users/'+u.telegramId));
        if(!dialog.open)return;
        show('Pengguna',pre(user),owner && u.role==='user' && !user.error ? btn(user.suspended?'Pulihkan akses portal':'Tangguhkan',
          ()=>confirmAction('Ubah akses pengguna?',user.suspended?'Blacklist Telegram lama tetap berlaku jika ada.':
            'Sesi web dicabut dan akses Telegram diblokir sampai Owner memulihkan akun.',
          ()=>v1('/admin/users/'+u.telegramId+'/access',{method:'PATCH',idempotent:true,body:{suspended:!user.suspended}}))):null);
      },'small')]));
    root.append(section('Pengguna','Cari data profil yang dapat ditampilkan.',append(el('div','stack'),edit([
      input('q','Cari Telegram ID, nama, atau username','','text',false),
      choice('role','Peran',[['','Semua'],'user','admin','owner']),
    ],'Cari pengguna',async data=>{
      const query=new URLSearchParams([...data].filter(([,v])=>v));
      if(!query.size)query.set('limit','20');
      renderUsers(await v1('/admin/users?'+query));
    }),results)));
    renderUsers(await v1('/admin/users'));return;
  }
  if(tab==='providers'){
    const data=await v1('/admin/providers');
    root.append(section('Akun provider','Token, data akun, dan kredensial tidak muncul di browser.',
      table(['Provider','Nama / ID','Status','Pemeriksaan','Kelola'],data,a=>[
        a.provider,a.name+' · '+a.id,badge(a.enabled?a.health:'nonaktif',a.enabled&&a.health==='healthy'?'ok':'warn'),date(a.checked),
        owner?wrap(btn('Uji API',()=>confirmAction('Uji akun provider?',a.name,()=>v1('/admin/providers/'+a.id+'/test',{method:'POST',idempotent:true})),'small'),
          btn(a.enabled?'Nonaktifkan':'Aktifkan',()=>confirmAction('Ubah status provider?',a.name,()=>v1('/admin/providers/'+a.id,{method:'PATCH',body:{enabled:!a.enabled},idempotent:true})),'small'),
          btn('Ganti nama',()=>show('Nama akun provider',edit([input('name','Nama akun',a.name)],'Simpan',async data=>{
            await v1('/admin/providers/'+a.id,{method:'PATCH',body:{name:data.get('name')},idempotent:true});dialog.close();void draw();
          })),'small')):'Owner diperlukan',
      ])));
    return;
  }
  if(tab==='projects'){
    const data=await v1('/admin/projects');
    root.append(section('Developer project',null,table(['Project','Pemilik','Environment','Status','Kelola'],data,pj=>[
      pj.name,pj.owner,pj.environment,pj.status,
      owner?btn(pj.status==='active'?'Tangguhkan':'Aktifkan',()=>confirmAction('Ubah status project?','Kunci project yang ditangguhkan berhenti bekerja.',
        ()=>v1('/admin/projects/'+pj.id,{method:'PATCH',body:{suspended:pj.status==='active'},idempotent:true})),'small'):'Owner diperlukan'
    ])));return;
  }
  if(tab==='keys'){
    const data=await v1('/admin/api-keys');
    root.append(section('API key developer','Hanya metadata kunci yang dapat dilihat.',table(['Label','Prefix','Pemilik','Masa berlaku','Kelola'],data,k=>[
      k.name,k.prefix+'…',k.owner,date(k.expires),k.revoked?'Dicabut':owner?btn('Cabut',()=>confirmAction('Cabut API key?','Perubahan ini langsung berlaku.',
        ()=>v1('/admin/api-keys/'+k.id,{method:'DELETE'})),'small danger'):'Owner diperlukan'
    ])));return;
  }
  if(tab==='billing'){
    const [revenue,tx,withdrawals]=await Promise.all([optional(v1('/admin/revenue')),v1('/admin/transactions'),v1('/admin/withdrawals')]);
    root.append(section('Billing',null,grid(3,stats('Pembayaran bruto',money(revenue.collected),revenue.error||'30 hari'),
      stats('Refund',money(revenue.refunded),'Tercatat'),stats('Pembayaran',num(revenue.paid),'Pesanan terverifikasi'))));
    root.append(section('Transaksi',null,table(['ID','Sumber','Nominal','Status'],tx,t=>[t.id,t.type,money(t.total ?? t.amount),t.state])));
    root.append(section('Penarikan',null,table(['ID','Pengguna','Nominal','Status'],withdrawals,t=>[t.id,t.telegramId,money(t.amount),t.status])));
    return;
  }
  if(tab==='audit'){
    const [log,analytics,health]=await Promise.all([v1('/admin/audit-logs'),v1('/admin/analytics'),v1('/admin/system-health')]);
    root.append(section('Audit dan keamanan',null,grid(3,stats('Request',num(analytics.requests),'30 hari'),
      stats('Error',num(analytics.errors),'Respons ≥ 400'),stats('Rate limit',num(analytics.limited),'Respons 429'))));
    root.append(section('Aktivitas',null,table(['Waktu','Aktor','Tindakan','Resource'],log,l=>[date(l.at),l.actor,l.action,l.subject])));
    root.append(section('Kesehatan komponen',null,pre(health)));
    return;
  }
  if(tab==='deployments'){
    const data=await v1('/admin/deployments');
    const add=()=>show('Daftarkan hostname',edit([input('hostname','Hostname publik'),choice('method','Metode',['pterodactyl','reverse-proxy','cloudflare-tunnel','direct'])],
      'Buat challenge TXT',async form=>{
        const result=await v1('/admin/deployments',{method:'POST',body:Object.fromEntries(form),idempotent:true});
        void draw();show('Tambahkan record TXT DNS',p(result.txtName),pre(result.challenge),
          btn('Salin nilai TXT',()=>copy(result.challenge),'primary'));
      }));
    root.append(section('Deployment Manager','Validasi TXT membuktikan kontrol DNS. Routing, tunnel, dan TLS dikonfigurasi pada host.',
      pre(data.config),owner?btn('＋ Daftarkan hostname',add,'primary'):null));
    root.append(section('Hostname',null,table(['Hostname','Metode','Verifikasi DNS','Kelola'],data.domains,d=>[
      d.hostname,d.method,d.verified?date(d.verified):'Menunggu TXT',owner?wrap(btn('Lihat TXT',()=>show('Record TXT',p('_apxid-verification.'+d.hostname),pre(d.challenge)),'small'),
        btn('Periksa TXT',()=>confirmAction('Periksa DNS?',d.hostname,()=>v1('/admin/deployments/'+d.id+'/verify',{method:'POST',idempotent:true})),'small'),
        btn('Hapus',()=>confirmAction('Hapus entri?',d.hostname,()=>v1('/admin/deployments/'+d.id,{method:'DELETE'})),'small danger')):'Owner diperlukan'
    ])));return;
  }
  if(tab==='DNS grants'&&owner){
    const data=await v1('/admin/dns-grants');
    root.append(section('Delegasi zona','Grant memperbolehkan perubahan seluruh zona yang dipilih. Gunakan zona khusus pengguna bila memungkinkan.',
      table(['Grant','Pengguna','Akun','Zona','Kelola'],data,g=>[g.id,g.owner,g.account,g.zone,btn('Cabut',()=>confirmAction('Cabut grant?',
        'Akses REST ke zona ini berhenti.',()=>v1('/admin/dns-grants/'+g.id,{method:'DELETE'})),'small danger')]),
      btn('＋ Delegasi DNS',()=>show('Berikan akses DNS',edit([
        input('owner','Telegram ID pemilik grant','','number'),input('account','ID akun provider Cloudflare'),input('zone','Zone ID'),
      ],'Verifikasi dan simpan',async form=>{await v1('/admin/dns-grants',{method:'POST',idempotent:true,body:{
        owner:Number(form.get('owner')),account:form.get('account'),zone:form.get('zone')}});
        dialog.close();void draw();
      })),'primary')));
  }
}
async function status(root) {
  root.append(title('Status publik','Health check melaporkan apa yang dapat dijangkau dari proses web saat ini.'));
  const health=await v1('/status');
  root.append(grid(3,stats('Web',health.web,'HTTP listener merespons'),stats('Database',health.database,'Developer SQLite merespons'),
    stats('Telegram Bot',health.bot,health.bot==='ok'?'Heartbeat proses terbaru':'Tidak ada heartbeat terbaru')));
  root.append(section('Pengumuman',null,(await v1('/announcements')).map(a=>panel(el('h3',null,a.title),p(a.body))).reduce((parent,child)=>append(parent,child),el('div','stack'))));
}
const views={overview, market:r=>reference(r,true),docs:r=>reference(r),builder,status,projects,usage,customer,tickets,webhooks,admin};
async function draw(){
  const id=++renderSequence, name=current;
  nav();main.replaceChildren(p('Memuat '+pages[name][1]+'…'));
  const root=document.createDocumentFragment();
  try{await views[name](root);}catch(e){root.append(issue(e));}
  if(id===renderSequence){main.replaceChildren(root);window.scrollTo(0,0);}
}
async function init(){
  state.session=await optional(api('/auth/session'));
  if(state.session?.error)state.session=null;
  await draw();
}
void init();
