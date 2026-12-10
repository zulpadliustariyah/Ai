'use strict';

const { randomUUID } = require('node:crypto');
const { fail, MINUTE } = require('./store');
const { buyerKey } = require('../cloud/rdp');

async function findOffer(cloud, request) {
  const product=request.product || 'vps';
  if (![30,60,90].includes(request.duration)) throw fail(400,'VALIDATION','Durasi harus 30, 60, atau 90 hari.');
  if (product==='rdp') {
    try { buyerKey(request.publicKey || ''); } catch { throw fail(400,'VALIDATION','Public key Ed25519 dibutuhkan untuk RDP.'); }
  }
  const found=await cloud.commerce.catalog(request.tier,request.duration,true,product);
  const offer=found.items.find(item=>item.provider===request.provider && item.region===request.region &&
    item.size===request.size && item.image===request.image && item.amount===request.expectedAmount);
  if (!offer || cloud.commerce.checkoutMethods(product,request.expectedAmount).wallet!==true) {
    throw fail(409,'OFFER_CHANGED','Harga, stok, atau metode pembayaran telah berubah.');
  }
  return offer;
}

function queueCheckout(store, identity, request) {
  const id=randomUUID();
  store.tx(()=>{
    if (store.get("SELECT COUNT(*) AS n FROM dev_jobs WHERE owner=? AND state IN ('queued','running')",identity.owner).n>=5) {
      throw fail(409,'QUEUE_LIMIT','Terlalu banyak permintaan VPS yang menunggu.');
    }
    store.run(`INSERT INTO dev_jobs(id,owner,project,request,state,created,updated,key_id) VALUES (?,?,?,?,'queued',?,?,?)`,
      id,identity.owner,identity.project || null,JSON.stringify(request),store.now(),store.now(),
      identity.kind==='key'?identity.id:null);
    store.audit(identity.owner,'vps.checkout.queued',id);
  });
  return {id,state:'queued',orderId:id};
}

function jobStatus(store, cloud, owner, id, project) {
  const job=store.get('SELECT id,state,issue,created,updated FROM dev_jobs WHERE id=? AND owner=? AND (? IS NULL OR project=?)',id,owner,project || null,project || null);
  if (!job) throw fail(404,'NOT_FOUND','Permintaan VPS tidak ditemukan.');
  const order=cloud?.commerce.order(id);
  return {...job, orderId:order?.customer===owner ? order.id : null, orderState:order?.customer===owner ? order.state : null};
}

// Runs only in the bot's scheduler: legacy wallet top-up, debit and checkout share the same process writer.
async function drainCheckouts(store, cloud, db) {
  if (!cloud) return;
  const jobs=store.all(`SELECT * FROM dev_jobs WHERE state='queued' OR (state='running' AND lease_until<=?)
    ORDER BY created LIMIT 5`,store.now());
  for (const job of jobs) {
    const lease=randomUUID();
    if (!store.run(`UPDATE dev_jobs SET state='running',lease=?,lease_until=?,updated=? WHERE id=?
      AND (state='queued' OR (state='running' AND lease_until<=?))`,lease,store.now()+5*MINUTE,store.now(),job.id,store.now())) continue;
    let issue=null, state='accepted';
    try {
      const existing=cloud.commerce.order(job.id);
      if (existing) {
        if (existing.customer!==job.owner || existing.config.paymentMethod!=='wallet') throw fail(409,'ORDER_CONFLICT','Pesanan tidak cocok.');
        await cloud.commerce.finishWallet(job.owner,job.id);
      } else {
        if (await db.isBlacklisted(job.owner)) throw fail(403,'ACCOUNT_BLOCKED','Akun tidak aktif.');
        if (job.project && store.get('SELECT status FROM dev_projects WHERE id=? AND owner=?',job.project,job.owner)?.status!=='active') {
          throw fail(403,'PROJECT_SUSPENDED','Project tidak aktif.');
        }
        if (job.key_id && !store.get("SELECT id FROM dev_keys WHERE owner=? AND id=? AND revoked IS NULL AND expires>?",
          job.owner,job.key_id,store.now())) throw fail(403,'KEY_REVOKED','Key tidak berlaku lagi.');
        const request=JSON.parse(job.request);
        const offer=await findOffer(cloud,request);
        await cloud.commerce.payWallet(job.owner,job.id,offer,request.hostname,request.publicKey);
      }
      if (cloud.commerce.order(job.id)?.state==='wallet_declined') { issue='INSUFFICIENT_BALANCE'; state='rejected'; }
    } catch (err) {
      if (!err.status) continue; // Lease expiry recovers the same order ID; balance writes carry their original reference.
      issue=err.code; state='rejected';
    }
    store.run('UPDATE dev_jobs SET state=?,issue=?,lease=NULL,lease_until=NULL,updated=? WHERE id=? AND lease=?',
      state,issue,store.now(),job.id,lease);
  }
}

module.exports={findOffer,queueCheckout,jobStatus,drainCheckouts};
