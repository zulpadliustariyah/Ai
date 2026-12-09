'use strict';

// Error khusus supaya pesan ke user bisa ramah + menyertakan solusi.
class StepError extends Error {
  constructor(message, { fix, detail } = {}) {
    super(message);
    this.name = 'StepError';
    this.fix = fix || '';
    this.detail = detail || '';
  }
}

class SshError extends Error {
  constructor(message, { fix, code, detail } = {}) {
    super(message);
    this.name = 'SshError';
    this.fix = fix || '';
    this.code = code || '';
    this.detail = detail || '';
  }
}

class HostKeyChangedError extends SshError {
  constructor(known, seen) {
    super('Fingerprint SSH host berubah dari yang tercatat sebelumnya.', {
      fix: 'Jika VPS ini baru di-reinstall/rebuild, percayai fingerprint baru. Jika tidak, hentikan — ada kemungkinan penyadapan (MITM).',
      code: 'HOSTKEY_CHANGED',
    });
    this.known = known;
    this.seen = seen;
  }
}

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

module.exports = { StepError, SshError, HostKeyChangedError, TimeoutError };
