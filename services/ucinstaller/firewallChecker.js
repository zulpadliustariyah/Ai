'use strict';

// firewall_checker: UFW/iptables/nftables + port listening + probe EKSTERNAL dari host bot
// + (opsional) firewall UpCloud via API resmi. Tidak pernah mengklaim "terbuka" tanpa bukti probe.
const axios = require('axios');
const cfg = require('./config');
const { scrub, trimTail, kvParse } = require('./shell');
const net = require('./netProbe');

function portPlan({ apiPort = 8080, sftpPort = 2022, mode = null } = {}) {
  return [
    { port: 22, label: 'SSH', expect: 'open' },
    { port: 80, label: 'HTTP', expect: 'open' },
    { port: 443, label: 'HTTPS', expect: 'open' },
    { port: apiPort, label: 'Internal Wings', expect: mode === 'direct' ? 'open' : 'closed' },
    { port: sftpPort, label: 'SFTP', expect: 'open' },
    { port: 3306, label: 'Database', expect: 'closed' },
  ].filter((p, i, a) => a.findIndex(x => x.port === p.port) === i);
}

function parseUfw(text) {
  const t = String(text || '');
  const active = /Status:\s*active/i.test(t);
  const defaultIn = (t.match(/Default:\s*(\w+)\s*\(incoming\)/i) || [])[1] || null;
  const rules = [];
  for (const line of t.split('\n')) {
    const m = line.match(/^(\d{1,5}(?::\d{1,5})?)(?:\/(tcp|udp))?(?:\s+\(v6\))?\s+(ALLOW|DENY|REJECT|LIMIT)/i);
    if (m) rules.push({ port: m[1], proto: (m[2] || 'any').toLowerCase(), action: m[3].toUpperCase() });
  }
  return { active, defaultIn, rules };
}

function ufwVerdict(ufw, port) {
  if (!ufw.active) return null;
  const hit = ufw.rules.find(r => r.proto !== 'udp' && (r.port === String(port)));
  if (hit) return hit.action === 'ALLOW' || hit.action === 'LIMIT';
  return ufw.defaultIn === 'allow';
}

function parseListen(out) {
  const map = {};
  for (const line of String(out || '').split('\n')) {
    const [local, proc] = line.split('|');
    if (!local) continue;
    const i = local.lastIndexOf(':');
    if (i < 0) continue;
    const port = parseInt(local.slice(i + 1), 10);
    const addr = local.slice(0, i).replace(/^\[|\]$/g, '');
    const name = ((proc || '').match(/\("([^"]+)"/) || [])[1] || '';
    if (!Number.isFinite(port)) continue;
    (map[port] = map[port] || []).push({ addr, proc: name });
  }
  return map;
}

const isLocalOnly = (binds) => binds.length > 0 && binds.every(b => b.addr === '127.0.0.1' || b.addr === '::1' || b.addr.startsWith('127.'));

function judge({ port, expect, listening, localOnly, external }) {
  if (external === 'open') {
    return expect === 'closed'
      ? { level: 'fail', text: `TERBUKA dari internet — seharusnya tertutup. ${port === 3306 ? 'Database tidak boleh publik!' : 'Batasi lewat firewall.'}` }
      : { level: 'ok', text: 'Terbuka dari internet (diverifikasi dari host bot)' };
  }
  if (external === 'closed') {
    if (expect === 'closed') return { level: 'ok', text: 'Tidak ada layanan publik' };
    return listening && localOnly
      ? { level: 'warn', text: 'Layanan hanya mendengar di 127.0.0.1 — tidak bisa diakses publik' }
      : { level: 'warn', text: 'Port terjangkau tetapi tidak ada layanan yang mendengar' };
  }
  if (external === 'filtered') {
    if (expect === 'closed') return { level: 'ok', text: 'Terfilter (tidak terjangkau dari luar)' };
    return listening
      ? { level: 'fail', text: 'DIBLOKIR firewall walau layanan berjalan — cek Firewall UpCloud / UFW' }
      : { level: 'warn', text: 'Terfilter dan tidak ada layanan yang mendengar' };
  }
  return { level: 'warn', text: 'Probe eksternal gagal — hasil tidak pasti' };
}

async function collect(remote) {
  const r = await remote.run([
    'echo "###UFW"; (ufw status verbose 2>&1 | head -60)',
    'echo "###IPT"; (iptables -S 2>/dev/null | head -40)',
    'echo "###NFT"; (nft list ruleset 2>/dev/null | head -60)',
    'echo "###LISTEN"; (ss -ltnpH 2>/dev/null | awk \'{print $4"|"$6}\')',
  ].join('; '), { timeoutMs: 60000 });
  const parts = {};
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^###(\w+)$/);
    if (m) { cur = m[1]; parts[cur] = []; continue; }
    if (cur) parts[cur].push(line);
  }
  const text = (k) => (parts[k] || []).join('\n');
  const ipt = text('IPT');
  const nft = text('NFT');
  return {
    ufw: parseUfw(text('UFW')), ufwRaw: text('UFW'),
    iptablesPolicy: (ipt.match(/^-P INPUT (\w+)/m) || [])[1] || null,
    nftDrop: /hook input[\s\S]*?policy drop/i.test(nft),
    listen: parseListen(text('LISTEN')),
  };
}

// UpCloud API resmi (opsional; butuh subaccount API + UUID server).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const upcloudConfigured = () => Boolean(cfg.UPCLOUD_API_USER && cfg.UPCLOUD_API_PASSWORD);

async function upcloudRules(uuid) {
  const auth = { username: cfg.UPCLOUD_API_USER, password: cfg.UPCLOUD_API_PASSWORD };
  const base = 'https://api.upcloud.com/1.3';
  const [srv, fw] = await Promise.all([
    axios.get(`${base}/server/${uuid}`, { auth, timeout: 12000 }),
    axios.get(`${base}/server/${uuid}/firewall_rule`, { auth, timeout: 12000 }),
  ]);
  const raw = fw.data?.firewall_rules?.firewall_rule || [];
  const rules = (Array.isArray(raw) ? raw : [raw]).sort((a, b) => parseInt(a.position, 10) - parseInt(b.position, 10));
  return { enabled: srv.data?.server?.firewall === 'on', rules };
}

function simulateUpcloud(rules, port, family = 'IPv4') {
  for (const r of rules) {
    if (r.direction !== 'in' || (r.family && r.family !== family)) continue;
    if (r.protocol && r.protocol !== 'tcp') continue;
    const s = parseInt(r.destination_port_start || '0', 10);
    const e = parseInt(r.destination_port_end || r.destination_port_start || '0', 10);
    if (r.destination_port_start && (port < s || port > e)) continue;
    const restricted = Boolean(r.source_address_start && r.source_address_start !== '0.0.0.0');
    return { action: r.action, restricted, comment: r.comment || '', position: r.position };
  }
  return null;
}

async function check(remote, { ip, apiPort, sftpPort, mode, upcloudUuid }) {
  const plan = portPlan({ apiPort, sftpPort, mode });
  const local = await collect(remote);
  let up = null;
  let upError = null;
  if (upcloudUuid && upcloudConfigured()) {
    try { up = await upcloudRules(upcloudUuid); } catch (e) { upError = e.response ? `API UpCloud HTTP ${e.response.status}` : 'API UpCloud tidak terjangkau'; }
  }
  const rows = [];
  for (const p of plan) {
    const binds = local.listen[p.port] || [];
    const external = await net.probePort(ip, p.port, 4000);
    const verdict = judge({ port: p.port, expect: p.expect, listening: binds.length > 0, localOnly: isLocalOnly(binds), external });
    rows.push({
      ...p, listening: binds.length > 0, bind: binds.map(b => b.addr).join(','), proc: binds[0]?.proc || '',
      ufw: ufwVerdict(local.ufw, p.port), external, verdict,
      upcloud: up ? simulateUpcloud(up.rules, p.port) : null,
    });
  }
  const notes = [
    'UFW "allow" TIDAK berarti port terbuka dari internet — firewall UpCloud berada di luar VM dan bisa tetap memblokir.',
    'Probe dilakukan dari jaringan host bot; hasilnya bukti nyata dari satu titik, bukan jaminan dari seluruh internet.',
  ];
  if (!up) {
    notes.push(upcloudConfigured()
      ? (upError ? `Firewall UpCloud tidak terbaca: ${upError}.` : 'Firewall UpCloud tidak dibaca (UUID server belum diberikan).')
      : 'Firewall eksternal UpCloud tidak bisa dibaca: kredensial API (UPCLOUD_API_USER/UPCLOUD_API_PASSWORD) belum dikonfigurasi di bot. Jika memakai fitur firewall yang tidak bisa diubah, port yang diblokir hanya bisa dibuka lewat panel UpCloud.');
  } else if (!up.enabled) notes.push('Firewall UpCloud untuk server ini sedang OFF.');
  if (local.iptablesPolicy === 'DROP' || local.nftDrop) notes.push('Kebijakan default INPUT = DROP terdeteksi di iptables/nftables (di dalam VPS).');
  return { rows, ufw: local.ufw, iptablesPolicy: local.iptablesPolicy, nftDrop: local.nftDrop, upcloud: up, notes };
}

const ICON = { ok: '✅', warn: '⚠️', fail: '❌' };
function formatReport(rep, h) {
  const lines = ['<b>🛡 FIREWALL CHECKER</b>', ''];
  lines.push(`UFW: <b>${rep.ufw.active ? 'aktif' : 'tidak aktif'}</b>${rep.ufw.defaultIn ? ` (incoming: ${h(rep.ufw.defaultIn)})` : ''}`);
  lines.push(`iptables INPUT policy: <b>${h(rep.iptablesPolicy || 'n/a')}</b> · nftables drop: <b>${rep.nftDrop ? 'ya' : 'tidak'}</b>`);
  lines.push('');
  for (const r of rep.rows) {
    const ufwTxt = r.ufw === null ? 'UFW n/a' : (r.ufw ? 'UFW allow' : 'UFW blok');
    const upTxt = r.upcloud ? ` · UpCloud: ${h(r.upcloud.action)}${r.upcloud.restricted ? ' (sumber dibatasi)' : ''}` : '';
    lines.push(`${ICON[r.verdict.level]} <b>${r.port}</b> ${h(r.label)} — ${h(r.verdict.text)}`);
    lines.push(`    <i>listen: ${r.listening ? h(r.bind + (r.proc ? ` (${r.proc})` : '')) : 'tidak'} · ${ufwTxt} · probe: ${r.external}${upTxt}</i>`);
  }
  lines.push('');
  for (const n of rep.notes) lines.push(`ℹ️ ${h(n)}`);
  return lines.join('\n');
}

module.exports = { portPlan, parseUfw, ufwVerdict, parseListen, judge, collect, check, formatReport, upcloudConfigured, upcloudRules, simulateUpcloud, UUID_RE, isLocalOnly };
