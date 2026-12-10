'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const migrations = [`
  CREATE TABLE cloud_accounts (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, owner INTEGER NOT NULL, name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, health TEXT NOT NULL, checked_at INTEGER NOT NULL,
    info TEXT NOT NULL, UNIQUE(provider, owner, name)
  );
  CREATE INDEX account_lookup ON cloud_accounts(owner, provider, enabled);
  CREATE TABLE encrypted_api_credentials (
    account_id TEXT PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE, envelope TEXT NOT NULL
  );
  CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY, actor INTEGER NOT NULL, action TEXT NOT NULL,
    subject TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX audit_lookup ON audit_logs(subject, id);
  CREATE TABLE pricing_rules (
    account_id TEXT NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
    region TEXT NOT NULL, size TEXT NOT NULL, price TEXT NOT NULL,
    PRIMARY KEY(account_id, region, size)
  );
  CREATE TABLE orders (
    id TEXT PRIMARY KEY, customer INTEGER NOT NULL, account_id TEXT NOT NULL REFERENCES cloud_accounts(id),
    config TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0), state TEXT NOT NULL,
    created_at INTEGER NOT NULL, paid_at INTEGER, updated_at INTEGER NOT NULL
  );
  CREATE INDEX order_customer ON orders(customer, created_at);
  CREATE INDEX order_state ON orders(state, updated_at);
  CREATE TABLE payments (
    order_id TEXT PRIMARY KEY REFERENCES orders(id),
    reference TEXT NOT NULL UNIQUE, payable INTEGER, expires_at TEXT
  );
  CREATE TABLE cloud_instances (
    order_id TEXT PRIMARY KEY REFERENCES orders(id), provider_id TEXT NOT NULL,
    account_id TEXT NOT NULL REFERENCES cloud_accounts(id),
    region TEXT NOT NULL, details TEXT NOT NULL, delivery TEXT,
    UNIQUE(account_id, region, provider_id)
  );
  CREATE TABLE warranties (
    order_id TEXT PRIMARY KEY REFERENCES orders(id), expires_at INTEGER NOT NULL, allowance INTEGER NOT NULL
  );
  CREATE TABLE warranty_claims (
    id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES warranties(order_id),
    reason TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX open_claim ON warranty_claims(order_id) WHERE state IN ('pending','approved','replacing','uncertain');
  CREATE TABLE replacements (
    claim_id TEXT PRIMARY KEY REFERENCES warranty_claims(id), previous_id TEXT NOT NULL,
    new_id TEXT NOT NULL, at INTEGER NOT NULL
  );
`, `
  CREATE TABLE product_images (
    product TEXT PRIMARY KEY, telegram_file_id TEXT NOT NULL
  );
  CREATE TABLE refunds (
    order_id TEXT PRIMARY KEY REFERENCES orders(id), reference TEXT NOT NULL UNIQUE, at INTEGER NOT NULL
  );
`, `
  ALTER TABLE payments ADD COLUMN qr_envelope TEXT;
`, `
  CREATE TABLE order_notices (
    order_id TEXT NOT NULL REFERENCES orders(id),
    kind TEXT NOT NULL CHECK(kind IN ('receipt','expiry')),
    payload TEXT NOT NULL, created_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL, lease TEXT, lease_until INTEGER, sent_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(order_id, kind)
  );
  CREATE INDEX notice_pending ON order_notices(next_at) WHERE sent_at IS NULL;
  CREATE TABLE catalog_favorites (
    customer INTEGER NOT NULL, id TEXT NOT NULL, selection TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(customer,id)
  );
`, `
  CREATE TABLE support_tickets (
    id TEXT PRIMARY KEY, customer INTEGER NOT NULL,
    order_id TEXT REFERENCES orders(id), category TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','closed')),
    assigned_to INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    closed_at INTEGER, rating INTEGER CHECK(rating BETWEEN 1 AND 5)
  );
  CREATE INDEX ticket_customer ON support_tickets(customer,state,updated_at);
  CREATE INDEX ticket_queue ON support_tickets(state,assigned_to,updated_at);
  CREATE TABLE support_messages (
    id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    sender INTEGER NOT NULL, staff INTEGER NOT NULL CHECK(staff IN (0,1)),
    envelope TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX message_history ON support_messages(ticket_id, created_at);
  CREATE TABLE cloud_announcements (
    id TEXT PRIMARY KEY, author INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL CHECK(ends_at > starts_at),
    withdrawn INTEGER NOT NULL DEFAULT 0 CHECK(withdrawn IN (0,1))
  );
  CREATE TABLE service_aliases (
    order_id TEXT PRIMARY KEY REFERENCES orders(id), alias TEXT NOT NULL
  );
  CREATE TABLE cloud_preferences (
    customer INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('ticket','ready','expiry')),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    PRIMARY KEY(customer,kind)
  );
  CREATE TABLE instance_watch (
    order_id TEXT PRIMARY KEY REFERENCES cloud_instances(order_id),
    provider_id TEXT NOT NULL, next_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    claim TEXT, lease_until INTEGER
  );
  CREATE INDEX watch_due ON instance_watch(next_at);
  CREATE TABLE care_outbox (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('ticket','ready')),
    recipient INTEGER NOT NULL, staff INTEGER NOT NULL CHECK(staff IN (0,1)),
    subject TEXT NOT NULL, provider_id TEXT,
    next_at INTEGER NOT NULL, claim TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX care_due ON care_outbox(next_at);
`, `
  CREATE TABLE rdp_setups (
    order_id TEXT NOT NULL REFERENCES orders(id), tag TEXT NOT NULL, provider_id TEXT,
    host_pin TEXT NOT NULL, probe_envelope TEXT, password_envelope TEXT,
    state TEXT NOT NULL CHECK(state IN ('staged','checking','ready','review')),
    certificate TEXT, next_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    lease TEXT, lease_until INTEGER, notified_at INTEGER,
    PRIMARY KEY(order_id,tag)
  );
  CREATE INDEX rdp_check_due ON rdp_setups(state,next_at);
`, `
  CREATE TABLE cloud_orders_next (
    id TEXT PRIMARY KEY, customer INTEGER NOT NULL, account_id TEXT NOT NULL REFERENCES cloud_accounts(id),
    config TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount > 0 OR (amount=0 AND COALESCE(json_type(config,'$.staffProvision'),'')='true')),
    state TEXT NOT NULL, created_at INTEGER NOT NULL, paid_at INTEGER, updated_at INTEGER NOT NULL
  );
  INSERT INTO cloud_orders_next SELECT id,customer,account_id,config,amount,state,created_at,paid_at,updated_at FROM orders;
  DROP TABLE orders;
  ALTER TABLE cloud_orders_next RENAME TO orders;
  CREATE INDEX order_customer ON orders(customer, created_at);
  CREATE INDEX order_state ON orders(state, updated_at);
`, `
  CREATE TABLE cloud_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
`, `
  CREATE TABLE cloud_access_sends (
    order_id TEXT NOT NULL REFERENCES cloud_instances(order_id), provider_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('sending','sent','uncertain')),
    claim TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(order_id,provider_id)
  );
`, `
  CREATE TABLE warranty_checks (
    claim_id TEXT PRIMARY KEY REFERENCES warranty_claims(id),
    provider_id TEXT NOT NULL, automatic INTEGER NOT NULL CHECK(automatic IN (0,1)),
    verdict TEXT NOT NULL, provider_status TEXT,
    checked_at INTEGER, first_fault_at INTEGER, next_at INTEGER
  );
  CREATE INDEX warranty_check_due ON warranty_checks(next_at) WHERE next_at IS NOT NULL;
`, `
  CREATE TABLE cloud_app_jobs (
    id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
    provider_id TEXT NOT NULL, app TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','ready','rejected','review','released')),
    stage TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result TEXT
  );
  CREATE INDEX cloud_app_history ON cloud_app_jobs(order_id, created_at DESC);
  CREATE UNIQUE INDEX cloud_app_active ON cloud_app_jobs(order_id)
    WHERE state IN ('queued','running','review');
`];

function parseKey(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) throw new Error('CLOUD_CREDENTIAL_KEY harus berisi 64 karakter heksadesimal.');
  return Buffer.from(value, 'hex');
}

function vault(current, previous) {
  const key = parseKey(current);
  const keys = [key, ...(previous ? [parseKey(previous)] : [])];
  const kid = k => crypto.createHash('sha256').update(k).digest('hex').slice(0, 16);
  return {
    seal(data, scope) {
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(scope));
      const bytes = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
      return [kid(key), nonce.toString('hex'), cipher.getAuthTag().toString('hex'), bytes.toString('hex')].join('.');
    },
    open(envelope, scope) {
      const [id, nonce, tag, bytes] = envelope.split('.');
      const match = keys.find(k => kid(k) === id);
      if (!match) throw new Error('Kunci penyimpanan cloud tidak tersedia.');
      const cipher = crypto.createDecipheriv('aes-256-gcm', match, Buffer.from(nonce, 'hex'));
      cipher.setAAD(Buffer.from(scope));
      cipher.setAuthTag(Buffer.from(tag, 'hex'));
      return Buffer.concat([cipher.update(Buffer.from(bytes, 'hex')), cipher.final()]).toString('utf8');
    },
  };
}

function openStorage(filename) {
  const { DatabaseSync } = require('node:sqlite');
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(filename, 'a', 0o600));
    fs.chmodSync(filename, 0o600);
  }
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  try {
    // The orders replacement keeps the referenced table name, data and child
    // rows. SQLite cannot toggle this pragma inside a transaction.
    db.exec('PRAGMA foreign_keys=OFF');
    tx(() => {
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      if (version > migrations.length) throw new Error('Versi database cloud tidak didukung.');
      migrations.slice(version).forEach((sql, i) => {
        db.exec(sql);
        db.exec(`PRAGMA user_version=${version + i + 1}`);
      });
      if (version < migrations.length && db.prepare('PRAGMA foreign_key_check').get()) {
        throw new Error('Relasi database cloud tidak valid setelah migrasi.');
      }
    });
    db.exec('PRAGMA foreign_keys=ON');
  } catch (err) {
    db.close();
    throw err;
  }
  return {
    tx,
    run: (sql, ...args) => db.prepare(sql).run(...args).changes,
    get: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
    close: () => db.close(),
  };
}

const locksApp = (store, id) => Boolean(store.get(`SELECT 1 FROM cloud_app_jobs WHERE order_id=?
  AND state IN ('queued','running','review') LIMIT 1`, id));

module.exports = { locksApp, openStorage, vault };
