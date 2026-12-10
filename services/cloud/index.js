'use strict';

const path = require('node:path');
const apexid = require('../apexid');
const settings = require('../../settings');
const { openStorage, vault } = require('./storage');
const { adapterFor } = require('./providers');
const { createAccounts } = require('./accounts');
const { createCommerce } = require('./commerce');
const { createDNS } = require('./dns');
const { createExperience } = require('./experience');
const { createCare } = require('./care');
const { createApps } = require('./apps');
const { createRdp } = require('./rdp');
const { CloudSetupError, resolveCredentialKey, ensureSQLite } = require('./setup');
const { createConfiguration } = require('./configuration');
const legacy = require('../database');

let current;
function system({ initialize = false } = {}) {
  if (current) return current;
  const filename = process.env.CLOUD_DB_PATH ||
    path.join(process.env.DB_DIR || path.join(__dirname, '..', '..', 'database'), 'enterprise-cloud.sqlite');
  if (initialize) ensureSQLite();
  const credentialKey = resolveCredentialKey(filename, { initialize, configured: process.env.CLOUD_CREDENTIAL_KEY });
  if (!credentialKey) return null;
  if (!initialize) ensureSQLite();
  const previous = process.env.CLOUD_PREVIOUS_CREDENTIAL_KEY;
  if (previous && !/^[a-f0-9]{64}$/i.test(previous)) throw new CloudSetupError('CLOUD_PREVIOUS_CREDENTIAL_KEY harus berupa 64 karakter heksadesimal.');
  const keys = vault(credentialKey, previous);
  const store = openStorage(filename);
  const rdp = createRdp({ store, vault: keys });
  const accounts = createAccounts({ store, vault: keys, adapter: adapterFor });
  const configuration = createConfiguration({
    store, vault: keys, audit: accounts.audit, isAdmin: legacy.isAdmin, isOwner: legacy.isOwner,
    probeKey: apexid.probeCloudKey, walletAvailable: true,
    gatewayAvailable: () => settings.payment.enabled && settings.payment.baseUrl.startsWith('https://'),
    defaults: { vps: process.env.CLOUD_QRIS_SALES === 'true', rdp: process.env.CLOUD_RDP_SALES === 'true',
      apiKey: settings.payment.apiKey },
  });
  const gateway = {
    createQris: options => apexid.createQris({ ...options, apiKey: configuration.apiKey() }),
    checkStatus: options => apexid.checkStatus({ ...options, apiKey: configuration.apiKey() }),
    getQrPhoto: apexid.getQrPhoto,
  };
  const commerce = createCommerce({
    store, vault: keys, accounts, gateway, rdp, isStaff: legacy.isAdmin, canSell: configuration.canSell,
    wallet: {
      charge: legacy.cloudWalletPayment,
      refund: (customer, id, amount) => legacy.cloudWalletPayment(customer, id, amount, true),
    },
    limits: { min: settings.payment.qrisMin, max: settings.payment.qrisMax },
  });
  current = { accounts, commerce, configuration, rdp, dns: createDNS(accounts), experience: createExperience({ store, commerce }),
    apps: createApps({ store, commerce, audit: accounts.audit }),
    care: createCare({ store, vault: keys, accounts, commerce, isAdmin: legacy.isAdmin }),
    platformSummary: () => ({
      vps: store.get('SELECT COUNT(*) AS n FROM cloud_instances').n,
      vpsRecordedActive: store.get("SELECT COUNT(*) AS n FROM orders WHERE state='active'").n,
      pendingPayments: store.get("SELECT COUNT(*) AS n FROM orders WHERE state IN ('pending','invoice_creating','wallet_pending')").n,
    }),
    platformEvents(owner,since) {
      return store.all(`SELECT a.id,a.action,a.subject,a.outcome,a.at
        FROM audit_logs a LEFT JOIN support_tickets t ON a.subject=t.id
        WHERE a.at>=? AND (
          (a.actor=? AND (a.action='instance.reboot' OR a.action IN ('dns.POST','dns.DELETE')))
          OR (t.customer=? AND a.action IN ('support.created','support.message','support.closed','support.reopened'))
        ) ORDER BY a.id DESC LIMIT 100`,since,owner,owner);
    },
    logs: (prefix = '', subject = null) => subject ?
      store.all('SELECT * FROM audit_logs WHERE action LIKE ? AND subject=? ORDER BY id DESC LIMIT 15', prefix + '%', subject) :
      store.all('SELECT * FROM audit_logs WHERE action LIKE ? ORDER BY id DESC LIMIT 15', prefix + '%'),
    photo: product => store.get('SELECT telegram_file_id FROM product_images WHERE product=?', product)?.telegram_file_id,
    setPhoto: (actor, product, id) => store.tx(() => {
      store.run(`INSERT INTO product_images VALUES (?,?)
        ON CONFLICT(product) DO UPDATE SET telegram_file_id=excluded.telegram_file_id`, product, id);
      accounts.audit(actor, 'product.image', product);
    }),
  };
  return current;
}

let polling = false;
let carePolling = false;
let rdpPolling = false;
let warrantyPolling = false;
let fulfillmentPolling = false;
async function fulfillOrders(cloud) {
  if (fulfillmentPolling) return;
  fulfillmentPolling = true;
  try {
    for (const { id, customer } of cloud.commerce.walletPending()) {
      try { await cloud.commerce.finishWallet(customer, id); } catch { /* Retry the same wallet reference on the next poll. */ }
    }
    for (const { id, customer } of cloud.commerce.paidQueue()) {
      try { await cloud.commerce.provision(customer, id, { automatic: true }); } catch { /* Durable order state remains the source of truth. */ }
    }
  } finally { fulfillmentPolling = false; }
}
async function poll(telegram) {
  const cloud = system();
  if (!cloud) return;
  if (!rdpPolling) {
    rdpPolling = true;
    const lookup = (customer, id) => cloud.commerce.instanceAction(customer, id, 'details');
    void cloud.rdp.poll(lookup, telegram).catch(() => {}).finally(() => { rdpPolling = false; });
  }
  if (!carePolling) {
    carePolling = true;
    void cloud.care.poll(telegram).catch(() => {}).finally(() => { carePolling = false; });
  }
  if (!warrantyPolling) {
    warrantyPolling = true;
    void cloud.commerce.pollWarranty().catch(() => {}).finally(() => { warrantyPolling = false; });
  }
  // This queue resumes previously paid orders even if gateway checks are slow or disabled.
  const fulfillment = fulfillOrders(cloud).catch(() => {});
  if (polling) return fulfillment;
  polling = true;
  try {
    await cloud.experience.drain(telegram);
    for (const { id } of [...cloud.commerce.pending(), ...cloud.commerce.reviewsDue()]) {
      try {
        const res = await cloud.commerce.sync(id);
        if (res.changed && res.order.state === 'paid') {
          await cloud.experience.dispatch(telegram, id);
        }
      } catch { /* gateway or Telegram unavailable; status can be checked from My Services */ }
    }
  } finally { polling = false; }
  await fulfillment;
  await fulfillOrders(cloud);
}

module.exports = { system, poll, fulfillOrders };
