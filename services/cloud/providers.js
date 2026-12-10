'use strict';

const { isIP } = require('node:net');

class ProviderError extends Error {
  constructor(code, status = 0) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const invalidData = () => new ProviderError('INVALID_RESPONSE');
const list = data => {
  if (!Array.isArray(data)) throw invalidData();
  return data;
};
const enc = encodeURIComponent;
const bearer = token => `Bearer ${token}`;
function client(base, authorization, transport = fetch) {
  return async (route, { query = {}, method = 'GET', body } = {}) => {
    const url = new URL(base + route);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    try {
      const response = await transport(url, {
        method, redirect: 'error', signal: AbortSignal.timeout(9000),
        headers: { Authorization: authorization, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
      if (!response.ok) throw new ProviderError(response.status === 401 ? 'INVALID_TOKEN' :
        response.status === 403 ? 'FORBIDDEN' : `HTTP_${response.status}`, response.status);
      const data = response.status === 204 ? null : await response.json();
      if (data?.success === false || data?.result === 'failed' || data?.error) throw invalidData();
      return data;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('UNREACHABLE');
    }
  };
}

function instanceView(row) {
  if (!row?.id || typeof row.id !== 'string') throw invalidData();
  return { id: row.id, hostname: row.hostname || '', status: row.status || '',
    publicIp: isIP(row.public_ip) ? row.public_ip : null, privateIp: isIP(row.private_ip) ? row.private_ip : null,
    username: row.initial_user || null, tags: Array.isArray(row.tags) ? row.tags : [] };
}

function remaining(q, field) {
  const limit = q?.[`${field}_limit`];
  const usage = q?.[`${field}_usage`];
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(usage) || limit < 0 || usage < 0) throw invalidData();
  return Math.max(0, limit - usage);
}

function civo(request) {
  const get = (name, region) => request(`/${name}`, { query: { region } });
  function instanceRequest(id, region, suffix = '', method = 'GET', body) {
    return request(`/instances/${enc(id)}${suffix}`, { query: { region }, method, body });
  }
  return {
    async validate() {
      const regions = list(await request('/regions'));
      const region = regions.find(r => r.default && r.features?.iaas)?.code || regions.find(r => r.features?.iaas)?.code;
      if (!region) throw invalidData();
      const quota = await get('quota', region);
      if (typeof quota?.id !== 'string') throw invalidData();
      return { account: quota.default_user_id || quota.id, region, instanceSlots: remaining(quota, 'instance_count') };
    },
    async regions() {
      return list(await request('/regions')).filter(r => r.features?.iaas === true && typeof r.code === 'string');
    },
    async inventory(region, info) {
      if (info.out_of_capacity !== false) return { state: info.out_of_capacity ? 'OUT OF STOCK' : 'PROVIDER ERROR', region };
      const [sizes, images, quota, networks, keys, firewalls] = await Promise.all(
        ['sizes', 'disk_images', 'quota', 'networks', 'sshkeys', 'firewalls'].map(resource => get(resource, region)));
      const slots = remaining(quota, 'instance_count');
      const cpu = remaining(quota, 'cpu_core');
      const ram = remaining(quota, 'ram_mb');
      const disk = remaining(quota, 'disk_gb');
      const ip = remaining(quota, 'public_ip_address');
      const candidates = list(sizes).filter(s => s.selectable === true && typeof s.name === 'string' &&
        [s.cpu_cores, s.ram_mb, s.disk_gb].every(n => Number.isSafeInteger(n) && n > 0));
      const available = candidates.filter(s => s.cpu_cores <= cpu && s.ram_mb <= ram && s.disk_gb <= disk);
      const catalog = list(images).filter(i => /^available$/i.test(i.state) && typeof i.id === 'string')
        .map(i => ({ id: i.id, name: i.label || i.name || i.id, bytes: i.disk_image_size_bytes,
          slug: i.name, distribution: i.distribution, version: i.version, arch: i.architecture || i.arch,
          username: i.default_username }));
      const state = !(slots && ip && available.length && catalog.length) ? 'OUT OF STOCK' :
        slots < 3 || ip < 3 || candidates.length !== available.length ? 'LIMITED' : 'AVAILABLE';
      return {
        state, region, quota: { slots, cpu, ram, disk, ip }, sizes: available, images: catalog,
        networks: list(networks).map(n => ({ id: n.id, name: n.label || n.name || n.id })),
        keys: list(keys).map(k => ({ id: k.id, name: k.name })),
        firewalls: list(firewalls).map(f => ({ id: f.id, network: f.network_id, name: f.name })),
      };
    },
    async instances(region) {
      const rows = [];
      for (let page = 1; page <= 100; page++) {
        const data = await request('/instances', { query: { region, page, per_page: 100 } });
        rows.push(...list(data?.items).map(instanceView));
        if (!Number.isInteger(data.pages) || data.pages < 0) throw invalidData();
        if (page >= data.pages) return rows;
      }
      throw invalidData();
    },
    async create(config) {
      const result = await request('/instances', { method: 'POST', body: {
        count: 1, hostname: config.hostname, size: config.size, region: config.region,
        template_id: config.image, source_type: 'diskimage', source_id: config.image, network_id: config.network,
        firewall_id: config.firewall, public_ip: 'create', tags: config.tag,
        ...(config.sshKey && { ssh_key_id: config.sshKey }),
        ...(config.product === 'rdp' && { script: config.script }),
      } });
      const raw = Array.isArray(result) && result.length === 1 ? result[0] : result;
      return { instance: instanceView(raw), password: typeof raw.initial_password === 'string' ? raw.initial_password : null };
    },
    async details(id, region) { return instanceView(await instanceRequest(id, region)); },
    async action(id, region, action, value) {
      const operations = {
        start: ['/start', 'PUT'], stop: ['/stop', 'PUT'], reboot: ['/soft_reboots', 'POST'],
        delete: ['', 'DELETE'], tags: ['/tags', 'PUT', { tags: value }],
        snapshots: ['/snapshots', 'GET'], snapshot: ['/snapshots', 'POST', { name: value }],
      };
      if (!Object.hasOwn(operations, action)) throw new Error('Tindakan tidak dikenal.');
      const [route, method, body] = operations[action];
      return instanceRequest(id, region, route, method, body);
    },
    async zones() { return list(await request('/dns')); },
    async records(zone) {
      return list(await request(`/dns/${enc(zone)}/records`)).map(r => ({
        id: r.id, name: r.name, type: String(r.type).toUpperCase(), content: r.value, ttl: r.ttl, priority: r.priority,
      }));
    },
    async dnsWrite(zone, method, id, record) {
      const body = record && { name: record.relative, type: record.type.toLowerCase(),
        value: record.content, ttl: record.ttl, ...(record.type === 'MX' && { priority: record.priority }) };
      return request(`/dns/${enc(zone)}/records${id ? '/' + enc(id) : ''}`, { method, body });
    },
  };
}

function cloudflare(request) {
  async function zone(zoneId) {
    const data = await request('/zones/' + enc(zoneId));
    if (!data?.success || data.result?.id !== zoneId || typeof data.result.name !== 'string') throw invalidData();
    return { id: data.result.id, name: data.result.name };
  }
  async function pages(route) {
    const all = [];
    for (let page = 1; page <= 100; page++) {
      const data = await request(route, { query: { page, per_page: 50 } });
      if (data?.success !== true || !Number.isInteger(data.result_info?.total_pages)) throw invalidData();
      all.push(...list(data.result));
      if (page >= data.result_info.total_pages) return all;
    }
    throw invalidData();
  }
  return {
    async validate(zoneId) {
      if (zoneId) return { zone: await zone(zoneId) };
      const data = await request('/user/tokens/verify');
      if (!data?.success || data.result?.status !== 'active') throw new ProviderError('INVALID_TOKEN', 401);
      return { zones: (await pages('/zones')).length };
    },
    zones: () => pages('/zones'),
    zone,
    records: zone => pages(`/zones/${enc(zone)}/dns_records`),
    async dnsWrite(zone, method, id, record) {
      const { relative, ...body } = record || {};
      const data = await request(`/zones/${enc(zone)}/dns_records${id ? '/' + enc(id) : ''}`, {
        method: method === 'PUT' ? 'PATCH' : method, body: record ? body : undefined,
      });
      if (data?.success !== true || !data.result?.id) throw invalidData();
      return data.result;
    },
  };
}

const providers = {
  civo: { label: 'Civo Cloud', base: 'https://api.civo.com/v2', build: civo },
  cloudflare: { label: 'Cloudflare', base: 'https://api.cloudflare.com/client/v4', build: cloudflare },
  linode: { label: 'Linode / Akamai', base: 'https://api.linode.com/v4', probe: '/account',
    info: d => d?.email && ({ account: d.email, balance: d.balance, currency: 'USD' }) },
  digitalocean: { label: 'DigitalOcean', base: 'https://api.digitalocean.com/v2', probe: '/account',
    info: d => d?.account?.uuid && ({ account: d.account.uuid, droplets: d.account.droplet_limit, status: d.account.status }) },
  vultr: { label: 'Vultr', base: 'https://api.vultr.com/v2', probe: '/account',
    info: d => d?.account?.email && ({ account: d.account.email, balance: d.account.balance, currency: 'USD' }) },
  hetzner: { label: 'Hetzner', base: 'https://api.hetzner.cloud/v1', probe: '/servers',
    info: d => Array.isArray(d?.servers) && ({ serversOnPage: d.servers.length }) },
  upcloud: { label: 'UpCloud', base: 'https://api.upcloud.com/1.3', probe: '/account',
    info: d => d?.account?.username && ({ account: d.account.username, balance: d.account.credits, currency: d.account.currency }) },
};

function adapterFor(provider, token, transport) {
  if (!Object.hasOwn(providers, provider)) throw new Error('Provider tidak dikenal.');
  const def = providers[provider];
  const request = client(def.base, bearer(token), transport);
  return def.build ? def.build(request) : { async validate() {
    const info = def.info(await request(def.probe, { query: provider === 'hetzner' ? { per_page: 1 } : {} }));
    if (!info) throw invalidData();
    return info;
  } };
}

module.exports = { adapterFor, providers, ProviderError };
