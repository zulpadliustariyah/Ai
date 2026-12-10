'use strict';

const { randomUUID } = require('node:crypto');
const { providers, ProviderError } = require('./providers');

function createAccounts({ store, vault, adapter, now = Date.now }) {
  const cache = new Map();
  const audit = (actor, action, subject, outcome = 'ok') =>
    store.run('INSERT INTO audit_logs(actor,action,subject,outcome,at) VALUES (?,?,?,?,?)',
      actor, action, subject, outcome, now());
  const all = owner => store.all('SELECT * FROM cloud_accounts WHERE owner=? ORDER BY provider,name', owner);
  const get = (owner, id) => store.get('SELECT * FROM cloud_accounts WHERE owner=? AND id=?', owner, id);
  const envelope = id => store.get('SELECT envelope FROM encrypted_api_credentials WHERE account_id=?', id)?.envelope;
  const credentialScope = id => `cloud-account:${id}`;
  const code = err => err instanceof ProviderError ? err.code : 'LOCAL_ERROR';

  function save(owner, provider, name, sealed, info, id, actor, original = null) {
    if (!Object.hasOwn(providers, provider) || !/^[\p{L}\p{N} _.-]{1,48}$/u.test(name)) throw new Error('Nama atau provider tidak valid.');
    return store.tx(() => {
      if (original) {
        const current = get(owner, id);
        if (!current || current.provider !== provider || envelope(id) !== original) throw new Error('Akun berubah. Buka kembali.');
        const prior = JSON.parse(current.info).account;
        if (['civo', 'linode'].includes(provider) && owner === 0 && prior && prior !== info.account) {
          throw new Error('Akun token baru berbeda. Tambahkan sebagai akun API baru.');
        }
        store.run('UPDATE cloud_accounts SET name=?,health=?,checked_at=?,info=? WHERE id=?',
          name, 'healthy', now(), JSON.stringify(info), id);
      } else {
        store.run('INSERT INTO cloud_accounts(id,provider,owner,name,health,checked_at,info) VALUES (?,?,?,?,?,?,?)',
          id, provider, owner, name, 'healthy', now(), JSON.stringify(info));
      }
      store.run(`INSERT INTO encrypted_api_credentials VALUES (?,?)
        ON CONFLICT(account_id) DO UPDATE SET envelope=excluded.envelope`, id, sealed);
      cache.delete(id);
      audit(actor, original ? 'account.rotate' : 'account.add', id);
      return get(owner, id);
    });
  }

  async function validateDraft({ owner, provider, token, id = randomUUID(), actor, zoneId }) {
    const current = get(owner, id);
    if (current && current.provider !== provider) throw new Error('Provider tidak cocok.');
    const original = current ? envelope(id) : null;
    try {
      const bound = current && JSON.parse(current.info).zone?.id;
      if (zoneId && (provider !== 'cloudflare' || !/^[a-f0-9]{32}$/i.test(zoneId) || (bound && bound !== zoneId))) {
        throw new Error('Zone ID Cloudflare tidak valid.');
      }
      const info = await adapter(provider, token).validate(bound || zoneId);
      return { id, info, original, sealed: vault.seal(token, credentialScope(id)) };
    } catch (err) {
      audit(actor, 'account.validation', id, code(err));
      throw err;
    }
  }

  function credential(owner, id, { probe = false, management = false } = {}) {
    const row = get(owner, id);
    if (!row || (!probe && (!row.enabled || (!management && row.health !== 'healthy') || row.health === 'invalid'))) {
      throw new Error('Akun tidak tersedia.');
    }
    const sealed = envelope(id);
    return { row, sealed, token: vault.open(sealed, credentialScope(id)) };
  }

  function access(owner, id, opts) {
    const { row, sealed, token } = credential(owner, id, opts);
    return { row, sealed, api: adapter(row.provider, token) };
  }

  async function health(owner, id, actor) {
    const { api, sealed, row } = access(owner, id, { probe: true });
    let status = 'healthy';
    let info;
    let outcome = 'ok';
    try { info = await api.validate(JSON.parse(row.info).zone?.id); }
    catch (err) {
      outcome = code(err);
      status = err?.status === 401 ? 'invalid' : 'error';
    }
    store.tx(() => {
      if (envelope(id) !== sealed) return;
      if (info) store.run('UPDATE cloud_accounts SET health=?,checked_at=?,info=? WHERE id=?', status, now(), JSON.stringify(info), id);
      else store.run('UPDATE cloud_accounts SET health=?,checked_at=? WHERE id=?', status, now(), id);
      audit(actor, 'account.health', id, outcome);
      cache.delete(id);
    });
    return get(owner, id);
  }

  function change(owner, id, action, actor, name) {
    return store.tx(() => {
      const row = get(owner, id);
      if (!row) throw new Error('Akun tidak ditemukan.');
      if (action === 'delete') {
        if (store.get('SELECT id FROM orders WHERE account_id=? LIMIT 1', id)) throw new Error('Akun memiliki riwayat pesanan. Nonaktifkan jika diperlukan.');
        store.run('DELETE FROM cloud_accounts WHERE id=?', id);
      } else if (action === 'toggle') {
        store.run('UPDATE cloud_accounts SET enabled=? WHERE id=?', Number(!row.enabled), id);
      } else if (action === 'rename') {
        if (!/^[\p{L}\p{N} _.-]{1,48}$/u.test(name || '')) throw new Error('Nama tidak valid.');
        store.run('UPDATE cloud_accounts SET name=? WHERE id=?', name, id);
      } else throw new Error('Tindakan tidak dikenal.');
      cache.delete(id);
      audit(actor, 'account.' + action, id);
    });
  }

  function setAccount(owner, id, patch, actor) {
    return store.tx(() => {
      const old = get(owner,id);
      if (!old) throw new Error('Akun tidak ditemukan.');
      const { name = old.name, enabled = Boolean(old.enabled) } = patch;
      if (!/^[\p{L}\p{N} _.-]{1,48}$/u.test(name) || typeof enabled !== 'boolean') {
        throw new Error('Nama atau status akun tidak valid.');
      }
      store.run('UPDATE cloud_accounts SET name=?,enabled=? WHERE owner=? AND id=?',name,Number(enabled),owner,id);
      cache.delete(id);
      audit(actor,'account.settings',id);
      return get(owner,id);
    });
  }

  async function inventory(id, region, fresh = false) {
    const row = get(0, id);
    if (!row?.enabled) return [{ state: 'TEMPORARILY DISABLED', region }];
    if (row.provider !== 'civo' || row.health === 'invalid') return [{ state: 'PROVIDER ERROR', region, reason: 'INVALID_TOKEN' }];
    const key = region || '*';
    const hit = cache.get(id)?.get(key);
    if (!fresh && hit && (hit.pending || hit.expires > now())) return hit.promise;
    const regional = cache.get(id) || new Map();
    cache.set(id, regional);
    const startingEnvelope = envelope(id);
    const entry = { pending: true, expires: 0 };
    entry.promise = (async () => {
      try {
        const { api, sealed } = access(0, id, { management: true });
        const regions = (await api.regions()).filter(r => !region || r.code === region);
        if (!regions.length) return [{ state: 'OUT OF STOCK', region, reason: 'NO_COMPUTE_REGION' }];
        const results = [];
        for (let start = 0; start < regions.length; start += 2) {
          const batch = await Promise.all(regions.slice(start, start + 2).map(async item => {
            try { return await api.inventory(item.code, item); }
            catch (err) {
              audit(0, 'inventory.region', id, code(err));
              return { state: 'PROVIDER ERROR', region: item.code, reason: code(err), invalid: err?.status === 401 };
            }
          }));
          const invalid = batch.find(item => item.invalid);
          if (invalid) throw new ProviderError(invalid.reason, 401);
          results.push(...batch);
        }
        if (envelope(id) !== sealed || !get(0, id)?.enabled) return [{ state: 'TEMPORARILY DISABLED', region }];
        return results;
      } catch (err) {
        audit(0, 'inventory.read', id, code(err));
        if (err?.status === 401) store.run('UPDATE cloud_accounts SET health=\'invalid\' WHERE id=? AND EXISTS (SELECT 1 FROM encrypted_api_credentials WHERE account_id=? AND envelope=?)',
          id, id, startingEnvelope);
        return [{ state: 'PROVIDER ERROR', region, reason: code(err) }];
      }
    })().finally(() => {
      entry.pending = false;
      entry.expires = now() + 60_000;
    });
    regional.set(key, entry);
    return entry.promise;
  }

  return { audit, all, get, access, credential, health, change, setAccount, inventory, validateDraft, save };
}

module.exports = { createAccounts };
