'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { vault } = require('./cloud/storage');

let cached;
function cipher() {
  if (cached) return cached;
  const configured = process.env.WINDOWS_CREDENTIAL_KEY;
  if (configured) return (cached = vault(configured));
  const dir = process.env.DB_DIR || path.resolve(__dirname, '../database');
  const target = path.join(dir, '.windows-key');
  fs.mkdirSync(dir, { recursive: true });
  try {
    return (cached = vault(fs.readFileSync(target, 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const temporary = path.join(dir, '.windows-key.' + randomUUID());
  fs.writeFileSync(temporary, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(temporary, target);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  } finally { fs.unlinkSync(temporary); }
  return (cached = vault(fs.readFileSync(target, 'utf8')));
}

const scope = (record, field) => {
  if (!/^[\da-f-]{36}$/.test(record.credentialId || '') || !['sshSecret','winPassword'].includes(field)) throw new Error('Data login installer tidak lengkap.');
  return `windows-desktop:${record.credentialId}:${field}`;
};
const seal = (record, field, value) => cipher().seal(value, scope(record, field));
const open = (record, field) => record.privateConsole ? cipher().open(record[field + 'Envelope'], scope(record, field)) : record[field];
module.exports = { seal, open };
