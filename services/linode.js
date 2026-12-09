'use strict';

const BASE = 'https://api.linode.com/v4';
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const money = value => usd.format(value);
const addPrice = (a, b = 0) => Number((a + b).toFixed(6));

class LinodeError extends Error {
  constructor(status, reasons = []) {
    super('Linode request failed');
    this.status = status;
    this.quota = reasons.some(reason => /\b(quota|limit|maximum)\b/i.test(reason));
    this.billing = reasons.some(reason => /\b(billing|payment|balance|suspended|credit)\b/i.test(reason));
  }
}

function createClient(token, fetcher = globalThis.fetch) {
  async function request(path, { params, body, auth = false } = {}) {
    const url = new URL(BASE + path);
    if (params) url.search = new URLSearchParams(params).toString();
    const headers = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetcher(url, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const errors = Array.isArray(json?.errors) ? json.errors : [];
      throw new LinodeError(res.status, errors.map(entry => entry?.reason).filter(reason => typeof reason === 'string'));
    }
    if (!json || typeof json !== 'object') throw new Error('Invalid Linode response');
    return json;
  }

  async function list(path, auth = false) {
    const items = [];
    for (let page = 1; ; page++) {
      const result = await request(path, { auth, params: { page, page_size: 100 } });
      if (!Array.isArray(result.data) || !Number.isInteger(result.pages)) throw new Error('Invalid Linode catalog');
      items.push(...result.data);
      if (page >= result.pages) return items;
    }
  }

  return {
    async regions() {
      const [regions, availability] = await Promise.all([list('/regions'), list('/account/availability', true)]);
      const allowed = new Set(availability.filter(item => item.available?.includes('Linodes')).map(item => item.region));
      return regions.filter(region => region.status === 'ok' && region.site_type === 'core' &&
        region.capabilities?.includes('Linodes') && allowed.has(region.id)).sort((a, b) => a.label.localeCompare(b.label));
    },
    async plans(region) {
      const [types, availability] = await Promise.all([
        list('/linode/types'), request(`/regions/${encodeURIComponent(region)}/availability`),
      ]);
      const available = new Set(availability.filter(item => item.available === true).map(item => item.plan));
      return types.filter(plan => available.has(plan.id) && quote(plan, region, false))
        .sort((a, b) => quote(a, region, false).monthly - quote(b, region, false).monthly);
    },
    async images(region, plan) {
      const images = await list('/images');
      return images.filter(image => image.is_public && !image.is_product_image && !image.deprecated &&
        image.status === 'available' && image.size < plan.disk &&
        (!image.regions?.length || image.regions.some(entry => entry.region === region && entry.status === 'available')))
        .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
    },
    async billing() {
      const [account, settings] = await Promise.all([
        request('/account', { auth: true }), request('/account/settings', { auth: true }),
      ]);
      if (!Number.isFinite(account.balance) || !Number.isFinite(account.balance_uninvoiced) ||
          typeof settings.backups_enabled !== 'boolean') throw new Error('Invalid Linode billing details');
      return { balance: account.balance, uninvoiced: account.balance_uninvoiced, forcedBackups: settings.backups_enabled };
    },
    create: (body) => request('/linode/instances', { auth: true, body }),
  };
}

function regionalPrice(item, region) {
  const price = item?.region_prices?.find(entry => entry.id === region) ?? item?.price;
  if (price && Number.isFinite(price.hourly) && price.hourly >= 0 &&
      Number.isFinite(price.monthly) && price.monthly >= 0) return price;
  return null;
}

function quote(plan, region, backups) {
  const price = regionalPrice(plan, region);
  const backupPrice = backups && regionalPrice(plan.addons?.backups, region);
  if (!price || (backups && !backupPrice)) return null;
  return {
    hourly: addPrice(price.hourly, backupPrice?.hourly),
    monthly: addPrice(price.monthly, backupPrice?.monthly),
    backups,
  };
}

module.exports = { createClient, LinodeError, quote, money };
