'use strict';

const { spawn }=require('node:child_process');
const path=require('node:path');

// Stop the supervised stack on operator shutdown. Otherwise restart only the child
// that exited, with a backoff. The allocation is managed by the host.
const root=path.join(__dirname,'..');
const names={ bot:'index.js',web:'web/server.js',...(process.env.APX_WEBHOOK_EXTERNAL_WORKER==='1'&&{worker:'web/worker.js'}) };
const children=new Map(),timers=new Set();
let stopping=false;
function spawnChild(name,script,delay=1000) {
  if (stopping) return;
  const proc=spawn(process.execPath,[script],{cwd:root,stdio:'inherit',env:process.env});
  children.set(name,proc);
  const started=Date.now();
  proc.on('error',()=>process.stderr.write('APXID '+name+' tidak dapat dijalankan.\n'));
  proc.on('close',(code,signal)=>{
    children.delete(name);
    if (stopping) {
      if (!children.size) process.exitCode=0;
      return;
    }
    process.stderr.write('APXID '+name+' berhenti ('+(code ?? signal)+'); menjadwalkan restart.\n');
    const timer=setTimeout(()=>{
      timers.delete(timer);
      spawnChild(name,script,Date.now()-started>60_000?1000:Math.min(delay*2,30_000));
    },delay);
    timers.add(timer);
  });
}
function stop(){
  if (stopping) return;
  stopping=true;
  for (const timer of timers) clearTimeout(timer);
  for (const child of children.values()) child.kill('SIGTERM');
  setTimeout(()=>{for(const child of children.values())child.kill('SIGKILL');},10000).unref();
}
process.once('SIGINT',stop);process.once('SIGTERM',stop);
for(const [name,script] of Object.entries(names))spawnChild(name,script);
