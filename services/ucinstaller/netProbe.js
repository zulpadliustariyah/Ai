'use strict';

// Probe jaringan DARI HOST BOT (bukan dari dalam VPS) — inilah satu-satunya bukti "terbuka dari internet".
const net = require('net');
const tls = require('tls');
const https = require('https');
const dns = require('dns').promises;

function probePort(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const fin = (r) => { if (!done) { done = true; s.destroy(); resolve(r); } };
    s.setTimeout(timeoutMs);
    s.once('connect', () => fin('open'));
    s.once('timeout', () => fin('filtered'));
    s.once('error', (e) => fin(e.code === 'ECONNREFUSED' ? 'closed' : (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? 'filtered' : 'error')));
    s.connect(port, host);
  });
}

// Baca banner awal (SFTP Wings berbicara SSH → "SSH-2.0-...").
function readBanner(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let buf = '';
    let done = false;
    const fin = (r) => { if (!done) { done = true; s.destroy(); resolve(r); } };
    s.setTimeout(timeoutMs);
    s.once('timeout', () => fin(buf || null));
    s.once('error', () => fin(null));
    s.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\n')) fin(buf.split('\n')[0].trim()); });
    s.connect(port, host);
  });
}

// GET HTTPS dengan validasi sertifikat penuh. Status 4xx dari Wings (tanpa token) = hidup.
function httpsStatus(domain, port, path = '/', timeoutMs = 8000, connectHost = null) {
  return new Promise((resolve) => {
    const req = https.request({
      host: connectHost || domain, servername: domain, port, path, method: 'GET',
      headers: { Host: port === 443 ? domain : `${domain}:${port}` },
      rejectUnauthorized: true, timeout: timeoutMs,
    }, (res) => { res.resume(); resolve({ ok: true, status: res.statusCode }); });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'TIMEOUT' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req.end();
  });
}

// Informasi sertifikat yang benar-benar disajikan ke internet.
function tlsCertInfo(domain, port, timeoutMs = 8000, connectHost = null) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: connectHost || domain, servername: domain, port, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const c = s.getPeerCertificate();
      const authorized = s.authorized;
      const authError = s.authorizationError ? String(s.authorizationError) : '';
      s.end();
      if (!c || !c.valid_to) return resolve({ ok: false, error: 'NO_CERT' });
      const daysLeft = Math.floor((new Date(c.valid_to).getTime() - Date.now()) / 86400000);
      resolve({ ok: true, authorized, authError, daysLeft, validTo: c.valid_to, subject: c.subject && c.subject.CN, issuer: c.issuer && c.issuer.O });
    });
    s.on('timeout', () => { s.destroy(); resolve({ ok: false, error: 'TIMEOUT' }); });
    s.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
  });
}

async function resolveDomain(domain) {
  const safe = async (fn) => { try { return await fn(domain); } catch (_) { return []; } };
  const [a, aaaa] = await Promise.all([safe(dns.resolve4), safe(dns.resolve6)]);
  return { a, aaaa };
}

module.exports = { probePort, readBanner, httpsStatus, tlsCertInfo, resolveDomain };
