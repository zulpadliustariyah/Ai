'use strict';

// Trust-on-first-use untuk fingerprint SSH host (mencegah MITM pada koneksi berikutnya).
const db = require('../database');

let chain = Promise.resolve();
const locked = (fn) => { const run = chain.then(() => fn()); chain = run.catch(() => {}); return run; };

async function get(key) {
  const map = await db.read('uc_hosts');
  return (map && !Array.isArray(map) && map[key]) || null;
}

function set(key, fp, by) {
  return locked(async () => {
    let map = await db.read('uc_hosts');
    if (!map || Array.isArray(map)) map = {};
    map[key] = { fp, firstSeen: map[key]?.firstSeen || new Date().toISOString(), updatedAt: new Date().toISOString(), by };
    await db.write('uc_hosts', map);
  });
}

module.exports = { get, set };
