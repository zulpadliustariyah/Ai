'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');

class CloudSetupError extends Error {}

function readKey(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 64) {
      throw new CloudSetupError('Kunci cloud lokal tidak bisa dibaca dengan aman. Periksa file dengan izin 0600.');
    }
    const key = fs.readFileSync(fd, 'utf8');
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new CloudSetupError('Kunci cloud lokal tidak valid. Pulihkan dari cadangan.');
    return key;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err instanceof CloudSetupError) throw err;
    throw new CloudSetupError('Kunci cloud lokal tidak bisa dibaca. Periksa izin folder database.');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function hasDatabase(file) {
  try { return fs.statSync(file).size > 0; }
  catch (err) {
    if (err.code === 'ENOENT') return false;
    throw new CloudSetupError('Database cloud tidak bisa dibaca. Periksa folder penyimpanan bot.');
  }
}

function resolveCredentialKey(filename, { initialize = false, configured } = {}) {
  if (configured !== undefined && configured !== '') {
    if (!/^[a-f0-9]{64}$/i.test(configured)) throw new CloudSetupError('CLOUD_CREDENTIAL_KEY harus berupa 64 karakter heksadesimal. Jangan mengganti kunci yang sudah dipakai.');
    return configured;
  }
  const keyFile = filename + '.key';
  const key = readKey(keyFile);
  if (key) return key;
  if (!initialize) return null;
  if (hasDatabase(filename)) {
    // A concurrent initializer may have just installed its key and opened SQLite.
    const racedKey = readKey(keyFile);
    if (racedKey) return racedKey;
    throw new CloudSetupError('Database cloud lama sudah ada. Pulihkan CLOUD_CREDENTIAL_KEY asli atau file kunci lokal; bot tidak membuat kunci pengganti.');
  }
  const tmp = keyFile + '.' + randomUUID();
  try {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    try { fs.linkSync(tmp, keyFile); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    const created = readKey(keyFile);
    if (!created) throw new Error('Cloud credential was not created');
    return created;
  } catch {
    throw new CloudSetupError('Tidak bisa membuat kunci cloud. Pastikan folder database pada Files Pterodactyl dapat ditulis.');
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function ensureSQLite() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    if (typeof DatabaseSync !== 'function') throw new Error('SQLite unavailable');
  } catch {
    throw new CloudSetupError('Pilih image Node.js 24 di Pterodactyl, lalu stop dan start server. Runtime Node.js ini belum mendukung database cloud.');
  }
}

module.exports = { CloudSetupError, resolveCredentialKey, ensureSQLite };
