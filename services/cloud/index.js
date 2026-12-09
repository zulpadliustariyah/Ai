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
const { createRdp } = require('./rdp');
const legacy = require('../database');

let current;
function system() {
  if (current) return current;
  if (!process.env.CLOUD_CREDENTIAL_KEY) return null;
  const keys = vault(process.env.CLOUD_CREDENTIAL_KEY, process.env.CLOUD_PREVIOUS_CREDENTIAL_KEY);
  const filename = process.env.CLOUD_DB_PATH ||
    path.join(process.env.DB_DIR || path.join(__dirname, '..', '..', 'database'), 'enterprise-cloud.sqlite');
  const store = openStorage(filename);
  const rdp = createRdp({ store, vault: keys });
  const accounts = createAccounts({ store, vault: keys, adapter: adapterFor });
  const commerce = createCommerce({
    store, vault: keys, accounts, gateway: apexid, rdp, rdpSalesEnabled: process.env.CLOUD_RDP_SALES === 'true',
    limits: { min: settings.payment.qrisMin, max: settings.payment.qrisMax },
    salesEnabled: process.env.CLOUD_QRIS_SALES === 'true' && Boolean(process.env.APEXID_API_KEY) &&
      settings.payment.enabled && settings.payment.baseUrl.startsWith('https://'),
  });
  current = { accounts, commerce, rdp, dns: createDNS(accounts), experience: createExperience({ store, commerce }),
    care: createCare({ store, vault: keys, accounts, commerce, isAdmin: legacy.isAdmin }),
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
  if (polling) return;
  polling = true;
  try {
    await cloud.experience.drain(telegram);
    for (const { id } of cloud.commerce.pending()) {
      try {
        const res = await cloud.commerce.sync(id);
        if (res.changed && res.order.state === 'paid') {
          await cloud.experience.dispatch(telegram, id);
        }
      } catch { /* gateway or Telegram unavailable; status can be checked from My Services */ }
    }
  } finally { polling = false; }
}

module.exports = { system, poll };
