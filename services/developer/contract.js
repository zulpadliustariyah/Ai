'use strict';

const { SCOPES, FREE } = require('./store');
const VERSION = '/api/v1';
const text = (max, min = 1, extra = {}) => ({ type:'string', minLength:min, maxLength:max, ...extra });
const integer = (minimum,maximum) => ({ type:'integer',minimum,maximum });
const select = (...values) => ({ type:'string',enum:values });
const bool = { type:'boolean' };
const object = (properties,required=[]) => ({ type:'object',properties,required,additionalProperties:false });
const list = items => ({ type:'array',items });
const id = text(150,1,{pattern:'^[A-Za-z0-9_.~-]+$'});
const href = text(350,9,{pattern:'^https://'});
const page = { limit:integer(1,100), offset:integer(0,10_000) };
const period = { days:integer(1,30), project:id };
const project = { name:text(64), description:text(500,0), category:select('general','hosting','automation','dns','monitoring','billing'),
  environment:select('development','testing','production') };
const record = { name:text(253), type:select('A','AAAA','CNAME','TXT','MX'), content:text(2048),
  ttl:integer(1,86400), proxied:bool, priority:integer(0,65535) };
const specs = {
  profilePatch: { body:object({ name:text(64),bio:text(280,0) }) },
  preferencePatch:{ body:object({ ticket:bool, ready:bool, expiry:bool }) },
  projectCreate: { body:object(project,['name']) },
  projectPatch: { body:object(project) },
  keyList: { query:{...page,project:id} },
  keyCreate:{ body:object({ projectId:id,name:text(64), scopes:{...list(select(...SCOPES)),uniqueItems:true,minItems:1,maxItems:SCOPES.length},
    expiresDays:integer(1,365) },['projectId','name','scopes']), status:201 },
  rotateKey:{ body:object({ expiresDays:integer(1,365) }) },
  usage:{ query:period },
  projectList:{ query:page },
  logs:{ query:{...page, project:id, status:integer(100,599)} },
  serverList:{ query:{...page,state:text(24)} },
  providerFilter:{ query:{...page,tier:select('SUBSLOW','MEDIUM','ULTRA'),duration:{...integer(30,90),enum:[30,60,90]}, product:select('vps','rdp'),region:id} },
  orderVps:{ body:object({ provider:select('civo'), product:select('vps','rdp'),region:id, size:id, image:id,
    tier:select('SUBSLOW','MEDIUM','ULTRA'),duration:{...integer(30,90),enum:[30,60,90]}, hostname:text(32,1,{pattern:'^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'}),
    publicKey:text(512),expectedAmount:integer(1,100_000_000) },['provider','region','size','image','tier','duration','hostname','expectedAmount']),
    idempotent:true,status:202 },
  idempotent:{ idempotent:true },
  dnsNew:{ body:object(record,['name','type','content','ttl']),idempotent:true,status:201 },
  dnsPatch:{ body:object(record),idempotent:true },
  dnsCheck:{ body:object({ domainId:id,label:text(63,1,{pattern:'^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$'}) },['domainId','label']) },
  newTicket:{ body:object({ category:select('order','vps','dns','other'), message:text(1200,8), orderId:id },['category','message']),
    idempotent:true,status:201 },
  ticketList:{ query:{...page,state:select('open','closed','all')} },
  ticketReply:{ body:object({ message:text(1200,2) },['message']),idempotent:true,status:201 },
  newBackup:{ body:object({ serverId:id,name:text(64) },['serverId']),idempotent:true,status:201 },
  backups:{ query:{...page,serverId:id},requiredQuery:['serverId'] },
  backup:{ query:{serverId:id},requiredQuery:['serverId'] },
  backupDelete:{ query:{serverId:id},requiredQuery:['serverId'],idempotent:true },
  search:{ query:{...page,q:text(80),role:select('owner','admin','user')} },
  report:{ query:{ days:integer(1,90) } },
  adminProvider:{ body:object({ name:text(48),enabled:bool }),idempotent:true },
  grant:{ body:object({ owner:integer(1,Number.MAX_SAFE_INTEGER),account:id,zone:id },['owner','account','zone']),idempotent:true,status:201 },
  suspend:{ body:object({ suspended:bool },['suspended']),idempotent:true },
  limits:{ body:object({ keyPerMinute:integer(1,3000),userPerMinute:integer(1,5000),
    projectPerDay:integer(1,1000000) }),idempotent:true },
  newHook:{ body:object({ projectId:id,url:href,events:{...list(text(80)),minItems:1,maxItems:15,uniqueItems:true} },['projectId','url','events']),status:201 },
  patchHook:{ body:object({ url:href,events:{...list(text(80)),minItems:1,maxItems:15,uniqueItems:true},enabled:bool }) },
  newDomain:{ body:object({ hostname:text(253,4),method:select('reverse-proxy','cloudflare-tunnel','pterodactyl','direct') },['hostname','method']),
    idempotent:true,status:201 },
};
const groups = [];
function section(category, entries) {
  entries.forEach(([method,path,operation,scope,summary,opts])=>{
    groups.push({ number:groups.length+1,category,method,path:VERSION+path,operation,scope,summary,
      available:!scope || !scope.startsWith('planned:'), ...(typeof opts==='string' ? specs[opts] : opts) });
  });
}
const plan = msg => 'planned:' + msg;

section('User',[
  ['GET','/users/me','profile','account:read','Profil Telegram dan profil developer sendiri'],
  ['PATCH','/users/me','profilePatch','account:write','Simpan nama tampil dan bio developer','profilePatch'],
  ['GET','/users/me/activity','activity','account:read','Riwayat aktivitas akun developer',{query:page}],
  ['GET','/users/me/sessions','sessions','session','Lihat sesi web sendiri',{query:page}],
  ['DELETE','/users/me/sessions/{id}','sessionRemove','session','Cabut sesi web sendiri'],
  ['GET','/users/me/notifications','preferences','account:read','Preferensi notifikasi Telegram'],
  ['PATCH','/users/me/notifications','preferencePatch','account:write','Ubah preferensi notifikasi Telegram','preferencePatch'],
  ['GET','/users/me/security','security','account:read','Status sesi, kunci dan peran akun sendiri'],
  ['GET','/users/me/usage','usage','developer:read','Konsumsi, kuota dan latensi API sendiri','usage'],
  ['DELETE','/users/me','accountErase',plan('Kebijakan retensi dan penyelesaian order belum tersedia'),'Permintaan penghapusan akun'],
]);
section('VPS Management',[
  ['GET','/vps','servers','vps:read','VPS yang sudah dibuat untuk akun ini','serverList'],
  ['POST','/vps','vpsCreate','vps:write','Ajukan pembelian VPS/RDP dari saldo dengan harga yang disetujui','orderVps'],
  ['GET','/vps/{id}','vpsDetails','vps:read','Status live VPS milik pemanggil'],
  ['DELETE','/vps/{id}','vpsDelete','vps:write','Hapus VPS milik pemanggil','idempotent'],
  ['POST','/vps/{id}/reboot','vpsReboot','vps:write','Mulai ulang VPS milik pemanggil','idempotent'],
  ['POST','/vps/{id}/shutdown','vpsShutdown','vps:write','Matikan VPS milik pemanggil','idempotent'],
  ['POST','/vps/{id}/power-on','vpsPower','vps:write','Nyalakan VPS milik pemanggil','idempotent'],
  ['POST','/vps/{id}/rebuild','vpsRebuild',plan('Adapter Civo tidak menjalankan rebuild'),'Bangun ulang VPS'],
  ['GET','/vps/{id}/metrics','vpsMetrics',plan('Belum ada telemetry VPS historis'),'Metrik CPU, RAM dan jaringan VPS'],
  ['GET','/vps/{id}/history','vpsHistory','vps:read','Audit pesanan/VPS sendiri',{query:page}],
]);
section('Cloud Provider',[
  ['GET','/providers','providers','providers:read','Daftar adapter dan kemampuan saat ini'],
  ['GET','/providers/{id}','provider','providers:read','Kemampuan adapter provider'],
  ['GET','/providers/{id}/regions','regions','providers:read','Region dengan penawaran aktif','providerFilter'],
  ['GET','/providers/{id}/plans','plans','providers:read','Ukuran dan spesifikasi yang ditawarkan','providerFilter'],
  ['GET','/providers/{id}/images','images','providers:read','Image dari penawaran yang tersedia','providerFilter'],
  ['GET','/providers/{id}/availability','availability','providers:read','Stok penawaran berdasarkan kuota dan jaringan','providerFilter'],
  ['GET','/providers/{id}/quotas','quotas','admin','Kuota terukur dari akun provider bersama',{query:page}],
  ['GET','/providers/{id}/instances','providerInstances','vps:read','Instance pemanggil pada provider tertentu',{query:page}],
  ['GET','/providers/{id}/health','providerHealth','admin','Status pemeriksaan koneksi akun provider',{query:page}],
  ['GET','/providers/{id}/pricing','pricing','providers:read','Harga publik dan kombinasi katalog','providerFilter'],
]);
section('Pterodactyl',[
  ['GET','/pterodactyl/panels','panels','panels:read','Informasi panel yang dikonfigurasi'],
  ['GET','/pterodactyl/servers','panelServers','panels:read','Server panel yang tercatat milik pengguna',{query:page}],
  ['POST','/pterodactyl/servers','panelCreate',plan('Pembuatan panel mengikuti aturan pembelian dan role bot'),'Buat server panel'],
  ['GET','/pterodactyl/servers/{id}','panelServer','panels:read','Detail server panel milik pengguna'],
  ['DELETE','/pterodactyl/servers/{id}','panelDelete',plan('Sinkronisasi delete panel dan data legacy belum tersedia'),'Hapus server panel'],
  ['POST','/pterodactyl/servers/{id}/suspend','panelSuspend','admin','Suspend server panel yang tercatat','idempotent'],
  ['POST','/pterodactyl/servers/{id}/unsuspend','panelUnsuspend','admin','Pulihkan server panel yang tercatat','idempotent'],
  ['GET','/pterodactyl/nodes','panelNodes','admin','Daftar node panel dari API resmi',{query:page}],
  ['GET','/pterodactyl/nodes/{id}/resources','panelNode','admin','Kapasitas node panel dari API resmi'],
  ['GET','/pterodactyl/servers/{id}/resources','panelResources','panels:read','Status dan resource live server panel'],
]);
section('Billing & Wallet',[
  ['GET','/wallet','wallet','billing:read','Saldo IDR dari dompet Telegram'],
  ['GET','/wallet/transactions','walletHistory','billing:read','Mutasi dompet sendiri',{query:page}],
  ['POST','/wallet/deposit','walletDeposit',plan('Penulisan deposit legacy dipertahankan pada Telegram'),'Ajukan top up QRIS'],
  ['GET','/payments','payments','billing:read','Pembayaran cloud dan deposit sendiri',{query:page}],
  ['POST','/payments','paymentCreate',plan('Pembelian QRIS dari REST belum dibuka'),'Buat pembayaran'],
  ['GET','/payments/{id}','payment','billing:read','Detail pembayaran sendiri'],
  ['POST','/payments/{id}/verify','paymentVerify','billing:write','Verifikasi invoice Cloud pada gateway resmi','idempotent'],
  ['GET','/invoices','invoices','billing:read','Invoice pembelian Cloud sendiri',{query:page}],
  ['GET','/invoices/{id}','invoice','billing:read','Invoice Cloud sendiri'],
  ['POST','/subscriptions/{id}/renew','subscriptionRenew',plan('Perpanjangan berulang belum mempunyai siklus billing'),'Perpanjang masa aktif'],
]);
section('DNS & Domain',[
  ['GET','/domains','domains','dns:read','Zona yang diberikan kepada pemanggil oleh Owner',{query:page}],
  ['GET','/domains/{id}','domain','dns:read','Detail live zona yang diotorisasi'],
  ['GET','/domains/{id}/records','dnsRecords','dns:read','Daftar record pada zona yang diotorisasi',{query:page}],
  ['POST','/domains/{id}/records','dnsNew','dns:write','Buat record pada zona yang diotorisasi','dnsNew'],
  ['GET','/dns/records/{id}','dnsRecord','dns:read','Record DNS sendiri dengan ID grant~record'],
  ['PATCH','/dns/records/{id}','dnsPatch','dns:write','Ubah record pada zona yang diotorisasi','dnsPatch'],
  ['DELETE','/dns/records/{id}','dnsDelete','dns:write','Hapus record pada zona yang diotorisasi','idempotent'],
  ['POST','/subdomains/check','subdomainCheck','dns:read','Periksa apakah nama sudah mempunyai record','dnsCheck'],
  ['POST','/subdomains/purchase','subdomainPurchase',plan('Katalog harga dan reservasi subdomain belum ada'),'Beli subdomain'],
  ['GET','/subdomains/my','subdomainList',plan('Belum menyimpan kepemilikan pembelian per subdomain'),'Lihat subdomain yang dibeli'],
]);
section('Developer',[
  ['GET','/developer/projects','projectList','developer:read','Project developer sendiri','projectList'],
  ['POST','/developer/projects','projectCreate','session','Buat project dengan konfigurasi environment','projectCreate'],
  ['GET','/developer/projects/{id}','project','developer:read','Detail project sendiri'],
  ['PATCH','/developer/projects/{id}','projectPatch','session','Perbarui project sendiri','projectPatch'],
  ['DELETE','/developer/projects/{id}','projectDelete','session','Arsipkan project dan cabut API key'],
  ['GET','/developer/api-keys','keyList','session','Daftar kunci tersamarkan','keyList'],
  ['POST','/developer/api-keys','keyCreate','session','Terbitkan API key, secret hanya muncul sekali','keyCreate'],
  ['DELETE','/developer/api-keys/{id}','keyDelete','session','Cabut kunci project sendiri'],
  ['GET','/developer/api-usage','apiUsage','developer:read','Permintaan, error, P95, trafik dan biaya API','usage'],
  ['GET','/developer/api-logs','apiLogs','developer:read','Log metadata permintaan tanpa isi dan header','logs'],
]);
section('Support & Notification',[
  ['GET','/tickets','tickets','support:read','Daftar tiket support milik pemanggil','ticketList'],
  ['POST','/tickets','ticketNew','support:write','Buka tiket pada backend yang sama dengan bot','newTicket'],
  ['GET','/tickets/{id}','ticket','support:read','Tiket dan pesannya milik pemanggil',{query:page}],
  ['POST','/tickets/{id}/messages','ticketReply','support:write','Balas tiket sendiri','ticketReply'],
  ['POST','/tickets/{id}/attachments','ticketAttachments',plan('Lampiran dan pemindaian file belum tersedia'),'Unggah lampiran tiket'],
  ['GET','/notifications','notifications','support:read','Preferensi dan notifikasi pengumuman Telegram'],
  ['POST','/notifications','notificationSend',plan('Blast customer memerlukan kebijakan izin dan pengiriman'),'Kirim notifikasi'],
  ['GET','/announcements','announcements','public','Pengumuman aktif dari bot'],
  ['GET','/status','status','public','Status layanan web, koneksi database dan heartbeat bot'],
  ['GET','/incidents','incidents',plan('Belum ada rekam insiden yang persisten'),'Riwayat insiden'],
]);
section('Backup & Monitoring',[
  ['GET','/backups','backups','backup:read','Daftar backup pada server Pterodactyl milik pengguna','backups'],
  ['POST','/backups','backupCreate','backup:write','Ajukan backup Pterodactyl milik pengguna','newBackup'],
  ['GET','/backups/{id}','backup','backup:read','Detail backup pada server milik pengguna','backup'],
  ['POST','/backups/{id}/restore','backupRestore',plan('Adapter Pterodactyl belum mendukung restore di repo'),'Pulihkan backup'],
  ['DELETE','/backups/{id}','backupDelete','backup:write','Hapus backup pada server milik pengguna','backupDelete'],
  ['GET','/monitoring/overview','monitoring','monitoring:read','Jumlah VPS tercatat dan status pesanan sendiri'],
  ['GET','/monitoring/servers','monitoringServers','monitoring:read','Status live VPS sendiri',{query:page}],
  ['GET','/monitoring/alerts','monitoringAlerts','monitoring:read','Pesanan sendiri yang membutuhkan tindakan',{query:page}],
  ['GET','/monitoring/history','monitoringHistory','monitoring:read','Peristiwa provisioning dan garansi sendiri',{query:page}],
  ['GET','/monitoring/health','monitoringHealth','monitoring:read','Kesehatan komponen web dan bot'],
]);
section('Admin & Analytics',[
  ['GET','/admin/overview','adminOverview','admin','Ringkasan wallet, pengguna, transaksi cloud dan API'],
  ['GET','/admin/users','adminUsers','admin','Cari dan filter profil pengguna yang diizinkan','search'],
  ['GET','/admin/transactions','adminTransactions','admin','Pembayaran Cloud dan deposit terpilih',{query:page}],
  ['GET','/admin/withdrawals','adminWithdrawals','admin','Penarikan saldo tanpa nomor rekening',{query:page}],
  ['GET','/admin/providers','adminProviders','admin','Akun provider dan kondisi tanpa kredensial',{query:page}],
  ['GET','/admin/audit-logs','adminAudit','admin','Jejak audit operasi web dan Cloud',{query:page}],
  ['GET','/admin/analytics','adminAnalytics','admin','Analitik API, latensi dan jumlah transaksi','report'],
  ['GET','/admin/revenue','adminRevenue','admin','Pembayaran Cloud, nominal bruto dan refund tercatat','report'],
  ['GET','/admin/system-health','adminHealth','admin','Kesehatan web, database, bot dan pengiriman webhook'],
  ['GET','/admin/settings','adminSettings','admin','Konfigurasi merchant dan deployment yang aman ditampilkan'],
]);
section('Portal & Deployment',[
  ['POST','/developer/api-keys/{id}/rotate','rotateKey','session','Rotasi API key dan cabut versi lama','rotateKey'],
  ['GET','/developer/webhooks','hooks','session','Daftar tujuan webhook project sendiri',{query:page}],
  ['POST','/developer/webhooks','hookCreate','session','Buat webhook ke origin HTTPS yang disetujui','newHook'],
  ['PATCH','/developer/webhooks/{id}','hookPatch','session','Ubah atau nonaktifkan webhook sendiri','patchHook'],
  ['DELETE','/developer/webhooks/{id}','hookDelete','session','Nonaktifkan webhook dan hentikan pengiriman'],
  ['POST','/developer/webhooks/{id}/test','hookTest','session','Kirim event uji melalui antrean','idempotent'],
  ['GET','/developer/webhooks/{id}/deliveries','deliveries','session','Metadata pengiriman webhook sendiri',{query:page}],
  ['GET','/admin/users/{id}','adminUser','admin','Profil, saldo dan status akses pengguna'],
  ['PATCH','/admin/users/{id}/access','adminUserAccess','owner','Tangguhkan atau pulihkan akses Telegram dan web','suspend'],
  ['PATCH','/admin/settings/limits','adminLimits','owner','Sesuaikan batas request paket Free','limits'],
  ['GET','/admin/projects','adminProjects','admin','Daftar project developer seluruh platform',{query:page}],
  ['PATCH','/admin/projects/{id}','adminProject','owner','Tangguhkan atau aktifkan project','suspend'],
  ['GET','/admin/api-keys','adminKeys','admin','Daftar kunci tersamarkan, tanpa secret',{query:page}],
  ['DELETE','/admin/api-keys/{id}','adminKey','owner','Cabut satu API key developer'],
  ['PATCH','/admin/providers/{id}','adminProvider','owner','Atur nama atau status akun provider bersama','adminProvider'],
  ['POST','/admin/providers/{id}/test','adminProviderTest','owner','Jalankan pemeriksaan API akun provider','idempotent'],
  ['GET','/admin/dns-grants','grants','owner','Daftar grant DNS dari Owner',{query:page}],
  ['POST','/admin/dns-grants','grantCreate','owner','Delegasikan satu zona platform pada satu pengguna','grant'],
  ['DELETE','/admin/dns-grants/{id}','grantDelete','owner','Cabut akses pengguna ke satu zona'],
  ['GET','/admin/deployments','deployments','admin','Konfigurasi jaringan dan status verifikasi domain'],
  ['POST','/admin/deployments','domainCreate','owner','Mulai verifikasi TXT untuk hostname','newDomain'],
  ['POST','/admin/deployments/{id}/verify','domainVerify','owner','Periksa bukti TXT; tidak mengubah routing','idempotent'],
  ['DELETE','/admin/deployments/{id}','domainDelete','owner','Hapus entri hostname dari registry deployment'],
  ['GET','/marketplace','marketplace','public','Katalog API, scope, harga dan kuota'],
  ['GET','/developer/jobs','jobList','vps:read','Antrean pembelian VPS milik pemanggil',{query:page}],
  ['GET','/developer/jobs/{id}','job','vps:read','Status permintaan pembayaran/provisioning yang diajukan'],
]);
const canonical = value => value && typeof value==='object' ? Array.isArray(value) ? value.map(canonical) :
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
function validate(schema, value, label) {
  const valid = schema.type==='object' ? value && typeof value==='object' && !Array.isArray(value) :
    schema.type==='array' ? Array.isArray(value) : schema.type==='integer' ? Number.isSafeInteger(value) :
    typeof value===schema.type;
  if (!valid) throw new TypeError(label+' bertipe tidak valid.');
  if (schema.enum && !schema.enum.includes(value)) throw new TypeError(label+' memiliki pilihan yang tidak didukung.');
  if (schema.type==='string' && (value.length<(schema.minLength || 0) || value.length>(schema.maxLength ?? Infinity) ||
      /[\u0000-\u001f\u007f]/.test(value) || (schema.pattern && !new RegExp(schema.pattern).test(value)))) throw new TypeError(label+' tidak valid.');
  if (schema.type==='integer' && (value<schema.minimum || value>schema.maximum)) throw new TypeError(label+' di luar batas.');
  if (schema.type==='array') {
    if (value.length<(schema.minItems || 0) || value.length>(schema.maxItems ?? Infinity) ||
        (schema.uniqueItems && new Set(value).size!==value.length)) throw new TypeError(label+' mempunyai jumlah/isi yang tidak valid.');
    for (const element of value) validate(schema.items,element,label);
  }
  if (schema.type==='object') {
    if ((schema.required || []).some(k=>!Object.hasOwn(value,k))) throw new TypeError(label+' belum lengkap.');
    for (const k of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties,k)) throw new TypeError(label+' berisi field yang tidak didukung.');
      validate(schema.properties[k],value[k],label+'.'+k);
    }
  }
  return value;
}

const plans = [
  { ...FREE, status:'active' },
  ...['Starter','Professional','Enterprise'].map(name=>({name:name+' Developer',priceIdr:null,status:'planned'})),
];
const apiIndex = () => groups.map(({number,category,method,path,operation,scope,summary,available,query,body,idempotent,status,requiredQuery})=>({
  number,category,method,path,operation,scope:available ? scope : null,summary,available,
  ...(available ? { query,body,requiredQuery,idempotent:Boolean(idempotent),status:status || 200 } : { reason:scope.slice(8) }),
}));
const errorSchema=object({ error:object({ code:text(64),message:text(400),requestId:text(40) },['code','message','requestId']) },['error']);
const shape=(fields,required=[])=>({type:'object',properties:fields,required});
const string={type:'string'}, numeric={type:'number'}, count={type:'integer',minimum:0}, flag={type:'boolean'};
const optionalValue=(t)=>({type:[t,'null']});
const rId=shape({ id },['id']);
const epoch={type:'integer',minimum:0};
const keyResponse=shape({id,project:id,name:string,owner:count,prefix:string,scopes:list(string),expires:epoch,created:epoch,
  revoked:optionalValue('integer')},['id','project','scopes','expires']);
const instanceResponse=shape({id,hostname:string,status:string,publicIp:optionalValue('string'),privateIp:optionalValue('string'),tags:list(string)},['status']);
const orderShape=shape({id,state:string,product:select('vps','rdp'),provider:string,hostname:string,region:string,size:string,os:string,
  cpu:count,ram:count,storage:count,tier:string,days:count,amount:count,paidAt:optionalValue('integer'),createdAt:epoch},['id','state','product']);
const offerShape=shape({...orderShape.properties,image:id},['provider','region','size','image','amount']);
const profileShape=shape({name:string,bio:string,created:epoch},['name','bio']);
const preferenceShape=shape({ticket:bool,ready:bool,expiry:bool},['ticket','ready','expiry']);
const auditShape=shape({id:{type:['string','integer']},actor:count,action:string,subject:string,outcome:string,at:epoch},['id','action','at']);
const projectShape=shape({id,owner:count,...project,status:string,created:epoch,updated:epoch},['id','name','status','environment']);
const paymentShape=shape({id,type:string,state:string,method:string,amount:count,total:optionalValue('integer'),
  createdAt:{type:['integer','string']},paidAt:{type:['integer','string','null']},expiresAt:optionalValue('string')},['id','state','amount']);
const rowProvider=shape({id,name:string,commerce:flag,dns:flag},['id','name']);
const accountShape=shape({id,name:string,provider:string,enabled:flag,health:string,checked:epoch},['id','provider','enabled','health']);
const ticketSchema=shape({id,customer:count,order_id:optionalValue('string'),category:string,state:string,created_at:epoch,updated_at:epoch},['id','category','state']);
const announcement=shape({id,title:string,body:string,starts_at:epoch,ends_at:epoch},['id','title']);
const sessionSchema=shape({id,created:epoch,expires:epoch,revoked:optionalValue('integer'),current:flag},['id','expires']);
const quota=shape({name:string,priceIdr:optionalValue('integer'),keyPerMinute:count,userPerMinute:count,projectPerDay:count,projects:count,
  keysPerProject:count,status:string},['name','priceIdr']);
const stats=shape({requests:count,successful:count,errors:count,limited:count,averageMs:optionalValue('number'),
  p95Ms:optionalValue('number'),costIdr:count,byEndpoint:list(shape({operation:string,requests:count},['operation','requests'])),
  byDay:list(shape({day:string,requests:count},['day','requests'])),
  byProject:list(shape({project:optionalValue('string'),requests:count},['project','requests'])),
  byMinute:list(shape({minute:epoch,requests:count},['minute','requests'])),limits:quota},['requests','errors','p95Ms','costIdr']);
const backupShape=shape({uuid:id,name:string,bytes:count,is_successful:flag,is_locked:flag,created_at:string,
  completed_at:optionalValue('string')},['uuid']);
const health=shape({web:select('ok'),database:select('ok'),bot:select('ok','unknown'),version:string,worker:optionalValue('integer')},
  ['web','database','bot','version']);
const actionShape=shape({id,action:string,accepted:flag},['id','accepted']);
const domainShape=shape({id,zone:id,name:string,created:epoch},['id','zone']);
const dnsShape=shape({id,domainId:id,...record},['id','domainId','name','type']);
const panelShape=shape({serverId:{type:['string','integer']},identifier:id,serverName:string,status:string,nodeId:count,createdAt:string,
  live:shape({id:{type:['string','integer']},name:string,status:optionalValue('string'),suspended:flag,limits:{type:'object'}})},['serverId']);
const monitor=shape({...orderShape.properties,instance:instanceResponse},['id','state','product']);
const receipts=shape({orders:count,paid:count,products:count,collected:count,refunded:count,attention:count},['orders','collected','refunded']);
const nodeInfo=shape({id:{type:['string','integer']},name:string,memory:count,disk:count,maintenance_mode:flag,allocated_resources:{type:'object'}},['id']);
const terminal=shape({id,state:string,orderId:optionalValue('string'),orderState:optionalValue('string'),issue:optionalValue('string'),created:epoch,updated:epoch},['id','state']);
const hookShape=shape({id,owner:count,project:id,url:href,events:list(string),enabled:bool,created:epoch},['id','project','enabled']);
const deploymentShape=shape({id,hostname:string,method:string,challenge:string,created:epoch,verified:optionalValue('integer')},['id','hostname','method']);
const deployConfig=shape({hostBinding:string,internalPort:count,publicPort:optionalValue('integer'),publicUrl:optionalValue('string'),
  transport:string,trustedProxies:count,webhookDestinations:count},['hostBinding','internalPort','transport']);
const auditLogSchema=shape({id,project:optionalValue('string'),method:string, operation:string,status:count,elapsed:count,at:epoch},['id','operation','status']);
const adminUserSchema=shape({telegramId:count,username:string,firstName:string,lastName:string,role:string,joinedAt:string,lastActive:string,
  suspended:flag,controlledByPortal:flag,balance:count},['telegramId']);
const scopesSchema=shape({scope:string,category:string,path:string,method:string,summary:string,available:bool},['path','method','available']);
const activeSchemas = {
  profile:shape({telegramId:count,username:string,role:string,profile:profileShape},['telegramId','role','profile']),profilePatch:profileShape,
  activity:list(auditShape),sessions:list(sessionSchema),sessionRemove:shape({revoked:flag},['revoked']),
  preferences:preferenceShape,preferencePatch:preferenceShape,security:shape({role:string,loginMethod:select('Telegram'),
    activeKeys:count,activeSessions:count},['role','loginMethod','activeKeys','activeSessions']),
  usage:stats,servers:list(orderShape),vpsCreate:terminal,vpsDetails:monitor,vpsDelete:actionShape,vpsReboot:actionShape,
  vpsShutdown:actionShape,vpsPower:actionShape,vpsHistory:list(auditShape),providers:list(rowProvider),provider:rowProvider,
  regions:list(shape({region:string},['region'])),plans:list(shape({region:string,size:string,cpu:count,ram:count,storage:count},['region','size'])),
  images:list(shape({region:string,image:string,os:string},['region','image'])),
  availability:list(shape({region:string,size:string,image:string,state:string},['region','state'])),
  quotas:list(shape({account:id,regions:list(shape({region:string,state:string,quota:{type:'object'},reason:string},['state']))},['account','regions'])),
  providerInstances:list(orderShape),providerHealth:list(accountShape),pricing:list(offerShape),
  panels:shape({configured:flag,resources:flag},['configured','resources']),panelServers:list(panelShape),panelServer:panelShape,
  panelSuspend:actionShape,panelUnsuspend:actionShape,panelNodes:list(nodeInfo),panelNode:nodeInfo,
  panelResources:shape({current_state:string,is_suspended:flag,resources:shape({memory_bytes:count,cpu_absolute:numeric,disk_bytes:count,
    network_rx_bytes:count,network_tx_bytes:count,uptime:count})},['resources']),
  wallet:shape({balance:count,currency:select('IDR')},['balance','currency']),
  walletHistory:list(shape({id,type:string,amount:{type:'integer'},reference:string,balanceAfter:count,createdAt:string},['id','amount'])),
  payments:list(paymentShape),payment:paymentShape,paymentVerify:paymentShape,invoices:list(paymentShape),invoice:paymentShape,
  domains:list(domainShape),domain:domainShape,dnsRecords:list(dnsShape),dnsNew:dnsShape,dnsRecord:dnsShape,dnsPatch:dnsShape,
  dnsDelete:shape({id,deleted:flag},['id','deleted']),subdomainCheck:shape({name:string,exists:flag},['name','exists']),
  projectList:list(projectShape),project:projectShape,projectCreate:projectShape,projectPatch:projectShape,
  projectDelete:shape({id,status:select('deleted')},['id','status']),keyList:list(keyResponse),
  keyCreate:shape({...keyResponse.properties,secret:string},['id','secret','scopes','expires']),
  rotateKey:shape({...keyResponse.properties,secret:string},['id','secret','scopes','expires']),keyDelete:shape({id,revoked:flag},['id','revoked']),
  apiUsage:stats,apiLogs:list(auditLogSchema),tickets:list(ticketSchema),ticketNew:ticketSchema,
  ticket:shape({...ticketSchema.properties,messages:list(shape({id,staff:flag,at:epoch,text:string},['id','text']))},['id','messages']),
  ticketReply:shape({ticketId:id,accepted:flag},['ticketId','accepted']),notifications:shape({preferences:preferenceShape,announcements:list(announcement)},['preferences','announcements']),
  announcements:list(announcement),status:health,backups:list(backupShape),backupCreate:backupShape,backup:backupShape,
  backupDelete:shape({id,deleted:flag},['id','deleted']),monitoring:shape({total:count,recorded:count,needingAction:count,statusDefinition:string},['total','recorded']),
  monitoringServers:list(monitor),monitoringAlerts:list(orderShape),monitoringHistory:list(auditShape),monitoringHealth:health,
  adminOverview:shape({users:count,activeUsers:count,vps:count,vpsRecordedActive:count,pendingPayments:count,billing:receipts,
    providers:list(accountShape),projects:count,pendingWithdrawals:count,apiRequests:count,apiErrorRate:numeric,health},['users','apiRequests','health']),
  adminUsers:list(adminUserSchema),adminUser:adminUserSchema,adminUserAccess:shape({owner:count,suspended:flag},['owner','suspended']),
  adminTransactions:list(paymentShape),adminWithdrawals:list(shape({id,telegramId:count,amount:count,status:string,createdAt:string},['id','amount'])),
  adminProviders:list(accountShape),adminAudit:list(auditShape),adminAnalytics:stats,adminRevenue:receipts,adminHealth:health,
  adminSettings:shape({network:deployConfig,payment:shape({ready:flag,source:optionalValue('string')}),walletSharing:string,usage:quota},['network','usage']),
  hooks:list(hookShape),hookCreate:shape({...hookShape.properties,secret:string},['id','secret']),
  hookPatch:hookShape,hookDelete:hookShape,hookTest:shape({id,status:string},['id','status']),
  deliveries:list(shape({event:string,attempts:count,next:epoch,status:string,response_status:optionalValue('integer'),updated:epoch},['event','attempts','status'])),
  adminLimits:quota,adminProjects:list(projectShape),adminProject:shape({id,status:string},['id','status']),
  adminKeys:list(keyResponse),adminKey:shape({id,revoked:flag},['id','revoked']),adminProvider:accountShape,adminProviderTest:accountShape,
  grants:list(shape({id,owner:count,account:id,zone:id,created:epoch},['id','owner','zone'])),
  grantCreate:shape({id,owner:count,zone:id},['id','owner','zone']),grantDelete:shape({id,deleted:flag},['id','deleted']),
  deployments:shape({config:deployConfig,health,domains:list(deploymentShape)},['config','health','domains']),
  domainCreate:shape({id,hostname:string,txtName:string,challenge:string},['id','hostname','txtName','challenge']),
  domainVerify:shape({id,hostname:string,verified:flag,routingConfigured:flag},['id','verified','routingConfigured']),
  domainDelete:shape({id,deleted:flag},['id','deleted']),marketplace:shape({version:string,plans:list(quota),catalog:list(scopesSchema),
    webhookEvents:list(string)},['version','plans','catalog']),job:terminal,jobList:list(terminal),
};
function example(schema,key='') {
  if (schema.enum) return schema.enum[0];
  if (key==='requestId') return 'f8268023-8815-4a8c-86d6-26a4ae74784a';
  if (key==='url') return 'https://hooks.example.com/events';
  if (key==='id' || key==='projectId')return 'e94b1481-63f0-42af-a7a2-874d33a69008';
  if (schema.type==='object') return Object.fromEntries((schema.required || []).map(k=>[k,example(schema.properties[k],k)]));
  if (schema.type==='array') return Array.from({length:schema.minItems || 1},()=>example(schema.items,key));
  if (schema.type==='integer' || schema.type==='number') return schema.minimum || 0;
  if (schema.type==='boolean') return true;
  if (Array.isArray(schema.type)&&schema.type.includes('null'))return null;
  return key==='secret'?'[secret ini hanya ditampilkan saat dibuat]':'example';
}
function openapi() {
  const paths={};
  for (const route of groups) {
    const { method,path,operation,scope,summary,category,available,requiredQuery }=route;
    const parameters=[...path.matchAll(/\{([a-zA-Z0-9]+)\}/g)].map(([,name])=>({name,in:'path',required:true,schema:id,example:'id-resource'}));
    for (const [name,definition] of Object.entries(route.query || {})) parameters.push({name,in:'query',required:Boolean(requiredQuery?.includes(name)),schema:definition});
    if (route.idempotent) parameters.push({ name:'Idempotency-Key',in:'header',required:true,schema:text(100,8),example:'your-unique-request-key' });
    const data=activeSchemas[operation];
    if (available && !data) throw new Error('Missing response schema: '+operation);
    const error=description=>({ description,content:{'application/json':{schema:{$ref:'#/components/schemas/Error'}}} });
    (paths[path] ||= {})[method.toLowerCase()]={operationId:operation,summary,tags:[category],
      description:available ? 'Data dibatasi menurut sesi, scope, peran dan kepemilikan resource.' : scope.slice(8),
      'x-apxid-availability':available ? 'active':'planned','x-apxid-required-scope':available ? scope:null,
      'x-apxid-rate-limit':scope==='public' ? {requestsPerMinute:60} : {defaults:FREE,configurable:true},
      ...(route.idempotent && { 'x-apxid-write-environment':'production-key-or-web-session' }),
      security:!available || scope==='public' ? [] : ['session','admin','owner'].includes(scope) ? [{webSession:[]}] : [{bearerKey:[]},{webSession:[]}],
      parameters,
      ...(route.body && { requestBody:{required:true,content:{'application/json':{schema:route.body,example:example(route.body)}}} }),
      responses:available ? { [route.status || 200]:{ description:'Respons sukses',headers:{'X-Request-ID':{schema:{type:'string'}}},
        content:{'application/json':{schema:{type:'object',required:['data','requestId'],properties:{data,requestId:text(40)}},
          example:{data:example(data),requestId:example(text(40),'requestId')}}} },
      400:error('Validasi gagal'),401:error('Autentikasi dibutuhkan'),403:error('Scope, peran atau CSRF tidak memenuhi'),
      404:error('Resource tidak ditemukan'),409:error('Konflik atau hasil belum pasti'),413:error('Body terlalu besar'),
      415:error('Media type tidak didukung'),429:error('Batas permintaan tercapai'),
      503:error('Backend belum aktif atau tidak terjangkau') } : { 501:error('Operasi belum diimplementasikan') },
    };
  }
  return { openapi:'3.1.0', info:{title:'APXID Enterprise Cloud REST API',version:'1.0.0',
    description:'Kontrak MVP. x-apxid-availability menandai operasi aktif atau rencana.' },
    servers:[{url:'/'}],paths,components:{securitySchemes:{bearerKey:{type:'http',scheme:'bearer'},
      webSession:{type:'apiKey',in:'cookie',name:'apx_session',description:'Sesi Telegram; mutasi memerlukan X-CSRF-Token.'}},
      schemas:{Error:errorSchema}} };
}
module.exports={ groups, VERSION, validate, canonical, object, text, id, integer, page, openapi, apiIndex, plans };
