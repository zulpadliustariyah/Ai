'use strict';

const table=Uint32Array.from({length:256},(_,i)=>{
  let n=i;for(let j=0;j<8;j++) n=(n&1?0xedb88320:0)^(n>>>1);return n>>>0;
});
function crc32(bytes) {
  let n=0xffffffff;
  for (const byte of bytes) n=table[(n^byte)&255]^(n>>>8);
  return (n^0xffffffff)>>>0;
}
// Stored ZIP entries make these standalone starter downloads dependency-free.
function zip(files) {
  let offset=0;
  const parts=[], index=[];
  for (const [name,body] of Object.entries(files)) {
    const filename=Buffer.from(name), file=Buffer.from(body), crc=crc32(file);
    const h=Buffer.alloc(30),c=Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt32LE(crc,14);
    h.writeUInt32LE(file.length,18);h.writeUInt32LE(file.length,22);h.writeUInt16LE(filename.length,26);
    parts.push(h,filename,file);
    c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc,16);
    c.writeUInt32LE(file.length,20);c.writeUInt32LE(file.length,24);c.writeUInt16LE(filename.length,28);c.writeUInt32LE(offset,42);
    index.push(c,filename);offset+=h.length+filename.length+file.length;
  }
  const end=Buffer.alloc(22); const directory=Buffer.concat(index);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(index.length/2,8);end.writeUInt16LE(index.length/2,10);
  end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...parts,directory,end]);
}

const shared=`const base = new URL(process.env.APXID_URL);
const key = process.env.APXID_API_KEY;
if (!key || (base.protocol !== 'https:' && base.hostname !== 'localhost')) throw new Error('Set APXID_URL and APXID_API_KEY.');
export async function call(path) {
  const response = await fetch(new URL(path, base), {
    headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error((payload.error?.code || response.status) + ' · request ' + payload.requestId);
  return payload.data;
}
`;
const bot=`import { call } from './apxid.mjs';
import { setTimeout } from 'node:timers/promises';
const token=process.env.TG_BOT_TOKEN;
const operator=Number(process.env.TG_OWNER_ID);
if (!token || !Number.isSafeInteger(operator) || operator<1) throw new Error('Set TG_BOT_TOKEN and TG_OWNER_ID.');
const telegram=async(method,body)=>{
  const response=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error('Telegram request failed');
  return (await response.json()).result;
};
let offset=0;
for (;;) {
  try {
    const updates=await telegram('getUpdates',{offset,timeout:20,allowed_updates:['message']});
    for (const u of updates) {
      offset=u.update_id+1;
      if (u.message?.chat?.type!=='private' || u.message.from?.id!==operator || u.message.text!=='/vps') continue;
      const rows=await call('/api/v1/vps?limit=10');
      await telegram('sendMessage',{chat_id:operator,text:rows.map(r=>r.hostname+' · '+r.state).join('\\n') || 'Belum ada VPS.'});
    }
  } catch { console.error('Request failed; check settings and retry.'); await setTimeout(5000); }
}
`;
const definitions=[
  ['vps-management','VPS Management App','/api/v1/vps','vps:read','cli'],
  ['cloud-monitoring','Cloud Monitoring Dashboard','/api/v1/monitoring/overview','monitoring:read','web'],
  ['hosting-management','Hosting Management Bot','/api/v1/vps','vps:read','bot'],
  ['telegram-vps','Telegram VPS Bot','/api/v1/vps','vps:read','bot'],
  ['dns-management','DNS Management App','/api/v1/domains','dns:read','cli'],
  ['customer-billing','Customer Billing App','/api/v1/wallet/transactions','billing:read','cli'],
  ['server-status','Server Status Dashboard','/api/v1/monitoring/servers?limit=5','monitoring:read','web'],
  ['api-integration','API Integration Website','/api/v1/users/me','account:read','web'],
  ['resource-monitor','Cloud Resource Monitor','/api/v1/providers/civo/plans','providers:read','cli'],
  ['portfolio-backend','Developer Portfolio Backend','/api/v1/developer/projects','developer:read','web'],
];
function appSource(route,mode) {
  if (mode==='bot') return bot;
  if (mode==='cli') return `import { call } from './apxid.mjs';\ntry { console.log(JSON.stringify(await call(${JSON.stringify(route)}),null,2)); }\ncatch (err) { console.error(err.message); process.exitCode=1; }\n`;
  return `import { createServer } from 'node:http';\nimport { call } from './apxid.mjs';\n`+
    `createServer(async (req,res)=>{\n  if (req.method!=='GET' || req.url!=='/') { res.writeHead(404);return res.end(); }\n`+
    `  try { const data=await call(${JSON.stringify(route)}); res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}); res.end(JSON.stringify(data,null,2)); }\n`+
    `  catch { if (!res.headersSent) res.writeHead(502); res.end('Upstream APXID unavailable'); }\n}).listen(Number(process.env.PORT || 3000),'127.0.0.1');\n`;
}
const templates=new Map(definitions.map(([id,title,route,scope,mode])=>[id,{
  id,title,route,scope,mode, archive:()=>zip({
    'README.md':`# ${title}\n\nRequirements: Node.js 24+. Copy .env.example to .env, set APXID_URL and your own scoped API key (${scope}).\n\nRun: node --env-file=.env app.mjs\n\n${mode==='bot'?'In the bot private conversation, send /vps. This starter polls its own bot; do not reuse the platform bot token.':mode==='web'?'Access http://127.0.0.1:3000 on your machine. Keep the prototype local until you add application authentication.':'The app prints the JSON response in the console.'}\n\nAPI example: GET ${route}\nAuthorization: Bearer APXID_API_KEY\n\nUse a testing project first. Do not commit .env.\n`,
    '.env.example':'APXID_URL=https://your-apxid.example.com\nAPXID_API_KEY=\n'+(mode==='bot'?'TG_BOT_TOKEN=\nTG_OWNER_ID=\n':''),
    'apxid.mjs':shared,'app.mjs':appSource(route,mode),'.gitignore':'.env\n',
  }),
}]));
const templateIndex=()=>[...templates.values()].map(({archive,...meta})=>({...meta,url:'/templates/'+meta.id+'.zip'}));
module.exports={templates,templateIndex,zip};
