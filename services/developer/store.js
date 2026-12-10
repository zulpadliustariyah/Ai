'use strict';

const { randomBytes, randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HASH = 'sha256';
const hash = value => createHash(HASH).update(value).digest('hex');
const secret = kind => 'apx_' + kind + '_' + randomBytes(32).toString('base64url');
const tokenShape = /^apx_(?:login|session|key)_[A-Za-z0-9_-]{43}$/;
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const FREE = { name: 'Free Developer', priceIdr: 0, keyPerMinute: 60, userPerMinute: 120, projectPerDay: 5000,
  projects: 20, keysPerProject: 10 };
const SCOPES = Object.freeze([
  'account:read','account:write','vps:read','vps:write','providers:read','panels:read','backup:read','backup:write',
  'billing:read','billing:write','dns:read','dns:write','support:read','support:write','monitoring:read','developer:read',
]);
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function openDeveloper(filename, now = Date.now) {
  const { DatabaseSync } = require('node:sqlite');
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(filename, 'a', 0o600));
    fs.chmodSync(filename, 0o600);
  }
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params).changes;
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (err) { db.exec('ROLLBACK'); throw err; } };
  tx(() => {
    const version = get('PRAGMA user_version').user_version;
    if (version > 2) throw new Error('Unsupported developer database schema');
    if (!version) db.exec(`
      CREATE TABLE dev_logins (digest TEXT PRIMARY KEY, owner INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE dev_sessions (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, digest TEXT UNIQUE NOT NULL,
        csrf TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER);
      CREATE INDEX dev_sessions_owner ON dev_sessions(owner,expires);
      CREATE TABLE dev_profiles (owner INTEGER PRIMARY KEY, name TEXT NOT NULL, bio TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE dev_projects (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
        category TEXT NOT NULL, environment TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX dev_projects_owner ON dev_projects(owner,updated);
      CREATE TABLE dev_keys (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, project TEXT NOT NULL REFERENCES dev_projects(id),
        name TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, prefix TEXT NOT NULL, scopes TEXT NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER);
      CREATE INDEX dev_keys_owner ON dev_keys(owner, project, created);
      CREATE TABLE dev_usage_limit (bucket TEXT NOT NULL, start INTEGER NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(bucket,start));
      CREATE INDEX dev_limit_expiration ON dev_usage_limit(start);
      CREATE TABLE dev_requests (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, project TEXT, key_id TEXT,
        method TEXT NOT NULL, operation TEXT NOT NULL, status INTEGER NOT NULL, elapsed INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX dev_requests_owner ON dev_requests(owner,at);
      CREATE INDEX dev_requests_project ON dev_requests(project,at);
      CREATE INDEX dev_requests_time ON dev_requests(at);
      CREATE TABLE dev_intents (owner INTEGER NOT NULL, nonce TEXT NOT NULL, fingerprint TEXT NOT NULL,
        state TEXT NOT NULL, status INTEGER, response TEXT, created INTEGER NOT NULL, PRIMARY KEY(owner,nonce));
      CREATE TABLE dev_audit (id TEXT PRIMARY KEY, actor INTEGER NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX dev_audit_actor ON dev_audit(actor,at);
      CREATE TABLE dev_service (name TEXT PRIMARY KEY, heartbeat INTEGER NOT NULL);
      CREATE TABLE dev_dns_grants (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, account TEXT NOT NULL, zone TEXT NOT NULL,
        created INTEGER NOT NULL, UNIQUE(owner,account,zone));
      CREATE TABLE dev_jobs (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, project TEXT,
        request TEXT NOT NULL, state TEXT NOT NULL, issue TEXT, lease TEXT, lease_until INTEGER,
        created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX dev_jobs_due ON dev_jobs(state, lease_until, created);
      CREATE TABLE dev_deployments (id TEXT PRIMARY KEY, hostname TEXT UNIQUE NOT NULL, method TEXT NOT NULL,
        challenge TEXT NOT NULL, created INTEGER NOT NULL, verified INTEGER);
      CREATE TABLE dev_hooks (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, project TEXT NOT NULL REFERENCES dev_projects(id),
        url TEXT NOT NULL, events TEXT NOT NULL, envelope TEXT NOT NULL, enabled INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX dev_hooks_owner ON dev_hooks(owner,project);
      CREATE TABLE dev_events (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, type TEXT NOT NULL, resource TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE dev_deliveries (event TEXT NOT NULL REFERENCES dev_events(id), hook TEXT NOT NULL REFERENCES dev_hooks(id),
        attempts INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL, lease TEXT, lease_until INTEGER, status TEXT NOT NULL,
        response_status INTEGER, updated INTEGER NOT NULL, PRIMARY KEY(event,hook));
      CREATE INDEX dev_deliveries_due ON dev_deliveries(status,next);
      PRAGMA user_version=1;
    `);
    if (version<2) db.exec(`
      CREATE TABLE dev_controls (owner INTEGER PRIMARY KEY, suspended_at INTEGER NOT NULL, actor INTEGER NOT NULL);
      CREATE TABLE dev_policy (name TEXT PRIMARY KEY, number INTEGER NOT NULL);
      ALTER TABLE dev_jobs ADD COLUMN key_id TEXT;
      PRAGMA user_version=2;
    `);
  });

  const audit = (actor, action, subject) =>
    run('INSERT INTO dev_audit VALUES (?,?,?,?,?)', randomUUID(), actor, action, String(subject).slice(0, 120), now());

  function issueLogin(owner) {
    const value = secret('login');
    tx(() => {
      run('DELETE FROM dev_logins WHERE expires<=? OR owner=?', now(), owner);
      run('INSERT INTO dev_logins VALUES (?,?,?)', hash(value), owner, now() + 5 * MINUTE);
      audit(owner, 'login.issued', 'telegram');
    });
    return value;
  }

  function exchange(value) {
    if (!/^apx_login_[A-Za-z0-9_-]{43}$/.test(value)) throw fail(401,'INVALID_CODE','Kode Telegram tidak berlaku.');
    return tx(() => {
      const login = get('SELECT owner FROM dev_logins WHERE digest=? AND expires>?', hash(value), now());
      if (!login) throw fail(401,'INVALID_CODE','Kode Telegram tidak berlaku.');
      run('DELETE FROM dev_logins WHERE digest=?', hash(value));
      const id = randomUUID(), token = secret('session'), csrf = randomBytes(24).toString('base64url');
      const expires = now() + 8 * 60 * MINUTE;
      run('INSERT INTO dev_sessions VALUES (?,?,?,?,?,?,NULL)', id, login.owner, hash(token), csrf, now(), expires);
      audit(login.owner, 'login.completed', id);
      return { id, owner: login.owner, token, csrf, expires };
    });
  }

  function identity(token) {
    if (!tokenShape.test(token)) return null;
    if (token.startsWith('apx_session_')) {
      const row = get('SELECT id,owner,csrf,expires FROM dev_sessions WHERE digest=? AND expires>? AND revoked IS NULL', hash(token), now());
      return row && { ...row, kind:'session' };
    }
    if (!token.startsWith('apx_key_')) return null;
    const row = get(`SELECT k.id,k.owner,k.project,k.scopes,k.expires,p.environment FROM dev_keys k JOIN dev_projects p ON p.id=k.project
      WHERE k.digest=? AND k.expires>? AND k.revoked IS NULL AND p.status='active'`, hash(token), now());
    return row && { ...row, scopes:JSON.parse(row.scopes), kind:'key' };
  }

  function revokeSession(owner, id) {
    return tx(() => {
      if (!run('UPDATE dev_sessions SET revoked=? WHERE owner=? AND id=? AND revoked IS NULL', now(), owner, id)) return false;
      audit(owner, 'session.revoked', id);
      return true;
    });
  }

  function project(owner,id) {
    const row = get('SELECT * FROM dev_projects WHERE owner=? AND id=? AND status<>?', owner,id,'deleted');
    if (!row) throw fail(404,'NOT_FOUND','Project tidak ditemukan.');
    return row;
  }
  function createProject(owner, data) {
    return tx(() => {
      if (get("SELECT count(*) AS count FROM dev_projects WHERE owner=? AND status<>'deleted'",owner).count >= FREE.projects) {
        throw fail(409,'PROJECT_LIMIT','Batas jumlah project tercapai.');
      }
      const id = randomUUID();
      run('INSERT INTO dev_projects VALUES (?,?,?,?,?,?,?,?,?)', id, owner, data.name, data.description || '',
        data.category || 'general', data.environment || 'development', 'active', now(), now());
      audit(owner,'project.created',id);
      return project(owner,id);
    });
  }
  function changeProject(owner,id,data) {
    return tx(() => {
      const previous=project(owner,id);
      if (previous.status!=='active') throw fail(409,'PROJECT_SUSPENDED','Project sedang ditangguhkan.');
      const next={...previous,...data};
      run('UPDATE dev_projects SET name=?,description=?,category=?,environment=?,updated=? WHERE id=?',
        next.name,next.description,next.category,next.environment,now(),id);
      audit(owner,'project.updated',id);
      return project(owner,id);
    });
  }
  function setProjectStatus(actor,owner,id,status) {
    return tx(() => {
      project(owner,id);
      if (!['active','suspended','deleted'].includes(status)) throw new Error('Invalid status');
      run('UPDATE dev_projects SET status=?,updated=? WHERE id=?',status,now(),id);
      if (status==='deleted') run('UPDATE dev_keys SET revoked=COALESCE(revoked,?) WHERE project=?',now(),id);
      audit(actor,'project.'+status,id);
      return { id,status };
    });
  }
  const viewKey = ({ digest, scopes, ...row }) => ({ ...row, scopes: JSON.parse(scopes) });
  function newKey(owner, body, rotate) {
    return tx(() => {
      const old = rotate && get('SELECT * FROM dev_keys WHERE owner=? AND id=? AND revoked IS NULL AND expires>?',owner,rotate,now());
      if (rotate && !old) throw fail(404,'NOT_FOUND','API key aktif tidak ditemukan.');
      const id=old?.project || body.projectId;
      if (project(owner,id).status!=='active') throw fail(409,'PROJECT_SUSPENDED','Project sedang ditangguhkan.');
      if (old) run('UPDATE dev_keys SET revoked=? WHERE id=?',now(),old.id);
      const n=get('SELECT count(*) AS count FROM dev_keys WHERE project=? AND revoked IS NULL AND expires>?',id,now()).count;
      if (n >= FREE.keysPerProject) throw fail(409,'KEY_LIMIT','Batas API key tercapai.');
      const key = secret('key'), keyId=randomUUID(), scopes=old ? JSON.parse(old.scopes) : body.scopes;
      const expires=now()+(body.expiresDays || 30)*DAY;
      run('INSERT INTO dev_keys VALUES (?,?,?,?,?,?,?,?,?,NULL)',keyId,owner,id,old?.name || body.name,hash(key),key.slice(0,17),
        JSON.stringify(scopes),now(),expires);
      audit(owner,old ? 'key.rotated' : 'key.created',keyId);
      return { ...viewKey(get('SELECT * FROM dev_keys WHERE id=?',keyId)), secret:key };
    });
  }
  function revokeKey(actor,owner,id) {
    return tx(() => {
      if (!run('UPDATE dev_keys SET revoked=? WHERE owner=? AND id=? AND revoked IS NULL',now(),owner,id)) {
        throw fail(404,'NOT_FOUND','API key aktif tidak ditemukan.');
      }
      audit(actor,'key.revoked',id);
      return { id, revoked:true };
    });
  }

  function limit(buckets) {
    const current=now();
    return tx(() => {
      for (const [id, window, max] of buckets) {
        const start=Math.floor(current/window)*window;
        if ((get('SELECT used FROM dev_usage_limit WHERE bucket=? AND start=?',id,start)?.used || 0)>=max) {
          return Math.max(1,Math.ceil((start+window-current)/1000));
        }
      }
      for (const [id,window] of buckets) run(`INSERT INTO dev_usage_limit VALUES (?,?,1)
        ON CONFLICT(bucket,start) DO UPDATE SET used=used+1`,id,Math.floor(current/window)*window);
      return 0;
    });
  }

  function policy() {
    return {...FREE,...Object.fromEntries(all('SELECT name,number FROM dev_policy').map(r=>[r.name,r.number]))};
  }
  function savePolicy(owner,patch) {
    return tx(()=>{
      for(const [name,number] of Object.entries(patch)) {
        if(!['keyPerMinute','userPerMinute','projectPerDay'].includes(name) || !Number.isSafeInteger(number) || number<1) {
          throw fail(400,'VALIDATION','Kebijakan kuota tidak valid.');
        }
        run(`INSERT INTO dev_policy VALUES (?,?) ON CONFLICT(name) DO UPDATE SET number=excluded.number`,name,number);
      }
      audit(owner,'governance.limits.updated','free');
      return policy();
    });
  }
  function accountControl(actor,owner,suspended) {
    return tx(()=>{
      if(suspended)run(`INSERT INTO dev_controls VALUES (?,?,?) ON CONFLICT(owner) DO UPDATE SET
        suspended_at=excluded.suspended_at,actor=excluded.actor`,owner,now(),actor);
      else run('DELETE FROM dev_controls WHERE owner=?',owner);
      if(suspended)run('UPDATE dev_sessions SET revoked=COALESCE(revoked,?) WHERE owner=?',now(),owner);
      audit(actor,suspended?'user.suspended':'user.unsuspended',owner);
      return {owner,suspended};
    });
  }
  function beginIntent(owner,nonce,fingerprint) {
    return tx(() => {
      const old=get('SELECT * FROM dev_intents WHERE owner=? AND nonce=?',owner,nonce);
      if (old) {
        if (old.fingerprint!==fingerprint) throw fail(409,'IDEMPOTENCY_CONFLICT','Kunci ini sudah dipakai untuk permintaan lain.');
        if (old.state!=='complete') throw fail(409,'INTENT_UNCONFIRMED','Permintaan lama belum dapat dipastikan. Periksa status sebelum mencoba lagi.');
        return old;
      }
      run("INSERT INTO dev_intents VALUES (?,?,?,'pending',NULL,NULL,?)",owner,nonce,fingerprint,now());
      return null;
    });
  }
  function finishIntent(owner,nonce,status,data) {
    run("UPDATE dev_intents SET state='complete',status=?,response=? WHERE owner=? AND nonce=?",
      status,JSON.stringify(data),owner,nonce);
  }
  function record(entry) {
    run('INSERT INTO dev_requests VALUES (?,?,?,?,?,?,?,?,?)',entry.id,entry.owner,entry.project || null,entry.keyId || null,
      entry.method,entry.operation,entry.status,entry.elapsed,now());
  }
  function activity(owner,limit,offset) {
    return all('SELECT id,action,subject,at FROM dev_audit WHERE actor=? ORDER BY at DESC,id LIMIT ? OFFSET ?',owner,limit,offset);
  }
  function usage(owner, since, projectId) {
    const filter = 'at>=?' + (owner == null ? '' : ' AND owner=?') + (projectId ? ' AND project=?' : '');
    const args = [since, ...(owner == null ? [] : [owner]), ...(projectId ? [projectId] : [])];
    const totals=get(`SELECT COUNT(*) AS requests,COUNT(*) FILTER(WHERE status>=400) AS errors,
      COUNT(*) FILTER(WHERE status=429) AS limited,ROUND(AVG(elapsed),2) AS averageMs FROM dev_requests WHERE ${filter}`,...args);
    const p95=totals.requests ? get(`SELECT elapsed FROM dev_requests WHERE ${filter} ORDER BY elapsed LIMIT 1 OFFSET ?`,
      ...args,Math.ceil(totals.requests*.95)-1).elapsed : null;
    return { ...totals, successful:totals.requests-totals.errors, p95Ms:p95,costIdr:0,
      byEndpoint:all(`SELECT operation,COUNT(*) AS requests FROM dev_requests WHERE ${filter} GROUP BY operation ORDER BY requests DESC LIMIT 100`,...args),
      byProject:all(`SELECT project,COUNT(*) AS requests FROM dev_requests WHERE ${filter} GROUP BY project ORDER BY requests DESC LIMIT 100`,...args),
      byDay:all(`SELECT date(at/1000,'unixepoch') AS day,COUNT(*) AS requests FROM dev_requests WHERE ${filter} GROUP BY day ORDER BY day`,...args),
      byMinute:all(`SELECT CAST(at/60000 AS INTEGER)*60000 AS minute,COUNT(*) AS requests FROM dev_requests
        WHERE ${filter} AND at>=? GROUP BY minute ORDER BY minute`,...args,now()-60*MINUTE) };
  }
  function cleanup() {
    tx(() => {
      run('DELETE FROM dev_requests WHERE at<?',now()-32*DAY);
      run('DELETE FROM dev_usage_limit WHERE start<?',now()-2*DAY);
      run('DELETE FROM dev_logins WHERE expires<?',now());
      run('DELETE FROM dev_sessions WHERE expires<?',now()-DAY);
    });
  }
  return { get, all, run, tx, audit, issueLogin, exchange, identity, revokeSession, project, createProject, changeProject,
    setProjectStatus, newKey,revokeKey, viewKey, limit,policy,savePolicy,accountControl,beginIntent,finishIntent,record,activity,usage,cleanup,now,close:()=>db.close() };
}

let current;
const directory = () => process.env.DB_DIR || path.join(__dirname,'..','..','database');
function developer() { return current ||= openDeveloper(path.join(directory(),'developer.sqlite')); }
module.exports={ openDeveloper, developer, directory, hash, secret, fail, SCOPES, FREE, MINUTE, DAY };
