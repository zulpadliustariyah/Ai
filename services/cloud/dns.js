'use strict';

const { isIP } = require('node:net');
const { Resolver } = require('node:dns/promises');
const TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX'];
const host = value => value.length <= 253 && value.split('.').every(label =>
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
const rrName = value => value.length <= 253 && value.split('.').every(label =>
  /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label));

function recordInput(provider, zone, { name, type, content, ttl, proxied = false, priority }) {
  const suffix = zone.toLowerCase().replace(/\.$/, '');
  const raw = name.trim().toLowerCase();
  const stripped = raw.replace(/\.$/, '');
  const relative = stripped === suffix ? '@' : stripped.endsWith('.' + suffix) ?
    stripped.slice(0, -suffix.length - 1) : stripped;
  if (raw.endsWith('.') && relative === stripped) throw new Error('Nama record berada di luar zona.');
  if (!host(suffix) || (relative !== '@' && !rrName(relative))) throw new Error('Nama record tidak valid.');
  if (!TYPES.includes(type) || (provider === 'civo' && (type === 'AAAA' || proxied))) {
    throw new Error('Jenis record atau proxy ini tidak didukung provider.');
  }
  const target = content.trim();
  if (!target || target.length > 2048 || /[\r\n\0]/.test(target) ||
      (type === 'A' && isIP(target) !== 4) || (type === 'AAAA' && isIP(target) !== 6) ||
      (['CNAME', 'MX'].includes(type) && !host(target.replace(/\.$/, '')))) {
    throw new Error('Target record tidak valid.');
  }
  if (!Number.isInteger(ttl) || (ttl !== 1 && (ttl < 60 || ttl > 86400)) ||
      (provider === 'civo' && ttl === 1) || (proxied && (ttl !== 1 || !['A', 'AAAA', 'CNAME'].includes(type)))) {
    throw new Error('TTL tidak valid. Proxy Cloudflare memerlukan TTL otomatis (1).');
  }
  if (type === 'MX' && (!Number.isInteger(priority) || priority < 0 || priority > 65535)) throw new Error('Prioritas MX tidak valid.');
  const qualified = relative === '@' ? suffix : `${relative}.${suffix}`;
  if (!rrName(qualified)) throw new Error('Nama record terlalu panjang.');
  return { relative, name: qualified, type, content: target, ttl,
    ...(provider === 'cloudflare' && ['A', 'AAAA', 'CNAME'].includes(type) && { proxied }),
    ...(type === 'MX' && { priority }) };
}

function createDNS(accounts) {
  function connection(owner, accountId) {
    const result = accounts.access(owner, accountId, { management: true });
    if (!result.api.zones) throw new Error('Akun DNS tidak tersedia.');
    return result;
  }
  async function zone(owner, accountId, zoneId) {
    const conn = connection(owner, accountId);
    const bound = JSON.parse(conn.row.info).zone;
    if (bound && bound.id !== zoneId) throw new Error('Zone tidak terotorisasi.');
    const selected = bound ? await conn.api.zone(zoneId) :
      (await conn.api.zones()).find(z => z.id === zoneId && typeof z.name === 'string');
    if (!selected) throw new Error('Zone tidak terotorisasi.');
    const live = connection(owner, accountId);
    if (live.sealed !== conn.sealed) throw new Error('Akun DNS berubah. Buka kembali.');
    return { ...live, zone: selected };
  }
  const writes = new Set();
  const domains = {
    async zones(owner, accountId) {
      const conn = connection(owner, accountId);
      const bound = JSON.parse(conn.row.info).zone;
      if (bound) return [(await zone(owner, accountId, bound.id)).zone];
      return (await conn.api.zones()).map(z => ({ id: z.id, name: z.name }));
    },
    async zone(owner, accountId, zoneId) { return (await zone(owner, accountId, zoneId)).zone; },
    async records(owner, accountId, zoneId) {
      return (await zone(owner, accountId, zoneId)).api.records(zoneId);
    },
    async write(owner, actor, accountId, zoneId, method, id, input) {
      const subject = `${accountId}/${zoneId}`;
      const selected = await zone(owner, accountId, zoneId);
      if (id && !(await selected.api.records(zoneId)).some(r => r.id === id)) throw new Error('Record tidak ditemukan.');
      const body = input && recordInput(selected.row.provider, selected.zone.name, input);
      const live = connection(owner, accountId);
      if (live.sealed !== selected.sealed) throw new Error('Akun DNS berubah. Buka kembali.');
      try {
        const changed = await live.api.dnsWrite(zoneId, method, id, body);
        accounts.audit(actor, 'dns.' + method, subject, changed?.id || id || 'ok');
        return changed;
      } catch (err) {
        accounts.audit(actor, 'dns.' + method, subject, err.code || 'LOCAL_ERROR');
        throw err;
      }
    },
    async createOnce(owner, actor, accountId, zoneId, input) {
      const conn = await zone(owner, accountId, zoneId);
      const body = recordInput(conn.row.provider, conn.zone.name, input);
      const key = zoneId + '/' + body.name;
      if (writes.has(key)) throw new Error('Record sedang dibuat. Periksa kembali zona.');
      writes.add(key);
      try {
        const matches = (await conn.api.records(zoneId)).filter(r => r.name?.toLowerCase().replace(/\.$/, '') === body.name);
        const same = matches.find(r => r.type === body.type && r.content?.replace(/\.$/, '').toLowerCase() ===
          body.content.replace(/\.$/, '').toLowerCase() && r.ttl === body.ttl && Boolean(r.proxied) === Boolean(body.proxied));
        const latest = connection(owner, accountId);
        if (latest.sealed !== conn.sealed) throw new Error('Akun DNS berubah. Buka kembali.');
        if (same) return { record: same, unchanged: true };
        if (matches.some(r => r.type === body.type || r.type === 'CNAME' || body.type === 'CNAME')) {
          throw new Error('Record sudah ada dengan nilai berbeda. Edit dari pengelola DNS.');
        }
        return { record: await domains.write(owner, actor, accountId, zoneId, 'POST', null, input), unchanged: false };
      } finally { writes.delete(key); }
    },
  };
  return domains;
}

async function propagation(name, type, expected, proxied, resolver = new Resolver({ timeout: 2800, tries: 1 }), priority) {
  try {
    if (proxied) {
      const results = await Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)]);
      return results.some(r => r.status === 'fulfilled' && r.value.length) ? 'Proxy menjawab; origin tidak terlihat dari DNS publik.' : 'Proxy belum terlihat dari resolver bot.';
    }
    const clean = s => String(s).replace(/\.$/, '').toLowerCase();
    const records = await resolver.resolve(name, type);
    const match = records.some(v => type === 'TXT' ? v.join('') === expected :
      type === 'MX' ? clean(v.exchange) === clean(expected) && v.priority === priority : clean(v) === clean(expected));
    return match ? 'Record terlihat dari resolver bot.' : 'Record belum terlihat dari resolver bot.';
  } catch {
    return 'Record belum dapat diverifikasi dari resolver bot.';
  }
}

module.exports = { TYPES, recordInput, createDNS, propagation };
